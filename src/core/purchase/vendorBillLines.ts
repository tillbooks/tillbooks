/**
 * A45 (D237, area 07 Kreditoren und Zahlungen): the supplier bill with lines, rows kr-line-lines,
 * kr-line-mixed-rate, kr-line-qty, kr-line-discount and the Einkauf seam kr-line-match (`link_bill_line`).
 *
 * A bill with `lines[]` (1 to 100) is ONE bill: each line has its text, amount (net or gross as the bill's mode, or
 * quantity times unit price, rounded once per line), account, input-VAT code (chosen on purpose, `none` included,
 * the A17 US-A17.7 chokepoint) and optionally a cost centre and project. A `discount` line reduces the lines of its
 * own code (its amount is the reduction, a positive figure; a code's base never goes below zero).
 *
 * The figures are priced ONE line at a time through A06 (`figuresFor`, `computeLineTax`), so the rounding is once per
 * line and every line stamps its own VAT trace; the bill's head holds the sums (net, tax, gross, payable), the first
 * line's account, and the one code all lines share, else `mixed`. Posting is ONE entry built from the lines at the
 * same chokepoint as a head-only bill (`postBillRow`): debit each account net, debit the Vorsteuer per code, credit
 * 2000 the payable once. A bill without lines is untouched: it is one line made from its head, as before.
 *
 * The lines of a posted bill are frozen by `vendor_bill_line_frozen`; a draft's lines are rewritten by
 * `update_vendor_bill_draft`. Area 06 Einkauf owns the match; `link_bill_line` only stores and shows its result.
 */
import { homePartIndex, spreadTransfers } from '../accounts/costCentreSpread.js';
import type { SpreadPart } from '../accounts/costCentreSpread.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { STATED_TAX, type VatJournalLine } from '../vat/applyVat.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';

export const MIXED_TAX_CODE = 'mixed';

export interface VendorBillLineInput {
  text?: string;
  /** The line's amount in minor units (net or gross as the bill's `amountIsGross`). Absent: quantity times price. */
  amountMinor?: number;
  quantity?: number;
  unitPriceMinor?: number;
  taxCode: string;
  /** D340 point 3 (bills-vat): this line's VAT as the paper prints it, within `bills.vat_change_max_rappen`. */
  taxAmountMinor?: number | null;
  accountId: string;
  costCenterId?: string;
  projectId?: string;
  /** The item bought. Its expense account and input VAT code fill what the caller left open (`billLineFill.ts`). */
  itemId?: string;
  /** `discount` reduces the lines of its own code by `amountMinor` (a positive figure). */
  kind?: string;
  /** A45 US-A45.5 (kr-line-split, `bills.line_split = on`): the line spread over cost centres, by percent or amount. */
  splits?: { costCenterId?: string; projectId?: string; percent?: number; amountMinor?: number }[];
}

/** Quantity times price: ONE rounding per line, half away from zero, to the Rappen. */
export function quantityAmount(quantity: number, unitPriceMinor: number): number {
  const product = Math.round(quantity * unitPriceMinor * 1000) / 1000;
  return Math.sign(product) * Math.round(Math.abs(product));
}

/**
 * A45 US-A45.5: a line with splits becomes one priced part per split, each on its own cost centre, the amounts summing
 * to the line exactly (percent shares by largest remainder, the Rappen difference on the largest split).
 */
export function expandSplits(line: VendorBillLineInput, amount: number, field: string): { parts: { amountMinor: number; costCenterId?: string; projectId?: string }[] } | Result {
  const splits = line.splits;
  if (splits === undefined || splits.length === 0) return { parts: [{ amountMinor: amount, ...(line.costCenterId !== undefined ? { costCenterId: line.costCenterId } : {}), ...(line.projectId !== undefined ? { projectId: line.projectId } : {}) }] };
  if (!Array.isArray(splits) || splits.length > 20) return err('invalid_input', { field: `${field}.splits`, reason: 'one to twenty splits' });
  const byAmount = splits.every((s) => s.amountMinor !== undefined);
  const byPercent = splits.every((s) => s.percent !== undefined);
  if (!byAmount && !byPercent) return err('invalid_input', { field: `${field}.splits`, reason: 'every split by amount, or every split by percent' });
  let shares: number[];
  if (byAmount) {
    if (!splits.every((s) => Number.isSafeInteger(s.amountMinor) && (s.amountMinor as number) > 0)) return err('invalid_input', { field: `${field}.splits`, reason: 'positive amounts' });
    shares = splits.map((s) => s.amountMinor as number);
    if (shares.reduce((a, b) => a + b, 0) !== amount) return err('invalid_input', { field: `${field}.splits`, reason: 'the splits do not sum to the line', lineMinor: amount });
  } else {
    if (!splits.every((s) => typeof s.percent === 'number' && (s.percent as number) > 0)) return err('invalid_input', { field: `${field}.splits`, reason: 'positive percents' });
    const total = splits.reduce((a, s) => a + (s.percent as number), 0);
    if (Math.abs(total - 100) > 1e-9) return err('invalid_input', { field: `${field}.splits`, reason: 'the percents do not sum to 100' });
    const raw = splits.map((s) => (amount * (s.percent as number)) / 100);
    shares = raw.map(Math.floor);
    let rest = amount - shares.reduce((a, b) => a + b, 0);
    const largest = raw.indexOf(Math.max(...raw));
    shares[largest] = (shares[largest] as number) + rest;
    rest = 0;
  }
  return {
    parts: splits.map((s, i) => ({
      amountMinor: shares[i] as number,
      ...(s.costCenterId !== undefined ? { costCenterId: s.costCenterId } : {}),
      ...(s.projectId !== undefined ? { projectId: s.projectId } : {}),
    })),
  };
}

export interface PricedLine {
  position: number;
  kind: 'normal' | 'discount';
  text: string | null;
  quantity: number | null;
  unitPriceMinor: number | null;
  amountMinor: number;
  taxCode: string;
  accountId: string;
  costCenterId: string | null;
  projectId: string | null;
  itemId: string | null;
  splitsJson: string | null;
  statedTaxMinor: number | null;
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
  payableMinor: number;
  /** The posting legs of this line WITHOUT the payable credit, signed for a discount. */
  legs: VatJournalLine[];
  deductible: boolean;
  /** A06's kind of the line's code; `none` is a line without input tax. */
  taxKind: string;
}

export interface LinesFigures {
  netMinor: number;
  taxAmountMinor: number;
  grossMinor: number;
  payableMinor: number;
  lines: VatJournalLine[];
  /** At least one line carries an input tax the book may deduct (its tax may be zero, or a discount may take it back). */
  vorsteuerDeductible: boolean;
  /** At least one line carries an input-side code, deducted or not. */
  hasInputTax: boolean;
  headTaxCode: string;
  headAccountId: string;
  priced: PricedLine[];
}

/** What a line asks of the pricing function; supplied by `vendorBill.ts` so this module adds no second path. */
export type PriceOne = (line: { amountMinor: number; taxCode: string; accountId: string; costCenterId?: string; statedTaxMinor: number | null }) =>
  | { netMinor: number; taxAmountMinor: number; grossMinor: number; payableMinor: number; lines: VatJournalLine[]; vorsteuerDeductible: boolean; kind: string }
  | Result;

/** Validate and price the lines; answers the bill's sums and the merged legs (one payable credit). */
export function priceLines(
  raw: unknown,
  payableAccountId: string,
  price: PriceOne,
  checkLine: (line: VendorBillLineInput, field: string) => Result | null,
): LinesFigures | Result {
  if (!Array.isArray(raw) || raw.length === 0) return err('invalid_input', { field: 'lines', reason: 'one to a hundred lines' });
  if (raw.length > 100) return err('invalid_input', { field: 'lines', reason: 'at most a hundred lines' });
  const priced: PricedLine[] = [];
  for (const [i, value] of raw.entries()) {
    const field = `lines[${i}]`;
    if (value === null || typeof value !== 'object') return err('invalid_input', { field });
    const line = value as VendorBillLineInput;
    const kind = line.kind ?? 'normal';
    if (kind !== 'normal' && kind !== 'discount') return err('invalid_input', { field: `${field}.kind`, allowed: ['normal', 'discount'] });
    if (typeof line.accountId !== 'string' || line.accountId === '') return err('needs_account', { field: `${field}.accountId` });
    if (typeof line.taxCode !== 'string' || line.taxCode.trim() === '') {
      return err('needs_tax_code', { field: `${field}.taxCode`, hint: 'every line names its input code, or none for a line without MWST, on purpose' });
    }
    let amount = line.amountMinor;
    let quantity: number | null = null;
    let unit: number | null = null;
    if (line.quantity !== undefined || line.unitPriceMinor !== undefined) {
      if (typeof line.quantity !== 'number' || !Number.isFinite(line.quantity) || line.quantity <= 0) return err('invalid_input', { field: `${field}.quantity`, reason: 'a positive quantity' });
      if (!Number.isSafeInteger(line.unitPriceMinor) || (line.unitPriceMinor as number) < 0) return err('invalid_input', { field: `${field}.unitPriceMinor`, reason: 'a price of 0 or more in minor units (a reduction is a discount line)' });
      quantity = line.quantity;
      unit = line.unitPriceMinor as number;
      const computed = quantityAmount(quantity, unit);
      if (amount !== undefined && amount !== computed) return err('invalid_input', { field: `${field}.amountMinor`, reason: 'not quantity times price', expectedMinor: computed });
      amount = computed;
    }
    if (!Number.isSafeInteger(amount) || (amount as number) <= 0) return err('invalid_input', { field: `${field}.amountMinor`, reason: 'a positive amount in minor units' });
    if (line.text !== undefined && (typeof line.text !== 'string' || line.text.length > 500)) return err('invalid_input', { field: `${field}.text` });
    const checked = checkLine(line, field);
    if (checked) return checked;
    const split = expandSplits(line, amount as number, field);
    if ('ok' in split) return split;
    // D285 sp-rappen (F1, 17.12.2026): ONE pricing per line, splits or not, so the line's VAT is rounded once and the
    // bill's payable equals the supplier's figure to the Rappen. The priced legs sit on the largest part's cost
    // centre; untagged transfers on the same account then give every other part its share of what the line booked
    // there, by the split's own key (`spreadTransfers`). A defect fix with no setting (D285 point 2).
    // The key is the split's own (non-author check N2): its percents, scaled to integers, or its amounts. The gross
    // parts `expandSplits` rounded are not reused as weights, so the key is applied once, to what the line booked.
    const byPercent = Array.isArray(line.splits) && line.splits.length > 0 && line.splits.every((sp) => typeof sp.percent === 'number');
    const spreadParts: SpreadPart[] = split.parts.map((p, k) => ({
      costCenterId: p.costCenterId ?? null,
      weight: byPercent ? Math.round(((line.splits as { percent?: number }[])[k]?.percent as number) * 10_000) : p.amountMinor,
    }));
    const homeCc = spreadParts[homePartIndex(spreadParts)]?.costCenterId ?? null;
    const priced1 = price({ amountMinor: amount as number, taxCode: line.taxCode.trim(), accountId: line.accountId, statedTaxMinor: line.taxAmountMinor ?? null, ...(homeCc !== null ? { costCenterId: homeCc } : {}) });
    if ('ok' in priced1) return { ...priced1, field } as Result;
    const bookedOnAccount = priced1.lines
      .filter((l) => l.account === line.accountId)
      .reduce((n, l) => n + (l.debit ?? 0) - (l.credit ?? 0), 0);
    const transfers = spreadTransfers(line.accountId, 'debit', bookedOnAccount, spreadParts) as VatJournalLine[];
    const one = { ...priced1, lines: [...priced1.lines, ...transfers] };
    const sign = kind === 'discount' ? -1 : 1;
    const legs = one.lines
      .filter((l) => l.account !== payableAccountId)
      .map((l) => {
        // A discount books the mirror of the line it reduces: every leg swaps side, the trace turns negative at A02.
        const debit = sign === 1 ? l.debit : l.credit;
        const credit = sign === 1 ? l.credit : l.debit;
        const out: VatJournalLine = { account: l.account };
        if (debit !== undefined && debit > 0) out.debit = debit;
        if (credit !== undefined && credit > 0) out.credit = credit;
        if (l.costCenter !== undefined) out.costCenter = l.costCenter;
        if (l.taxCode !== undefined) out.taxCode = l.taxCode;
        if (l.taxBase !== undefined) out.taxBase = l.taxBase;
        if (l.taxAmount !== undefined) out.taxAmount = l.taxAmount;
        if (l.supplyDate !== undefined) out.supplyDate = l.supplyDate;
        if (l[STATED_TAX] === true) out[STATED_TAX] = true;
        return out;
      });
    priced.push({
      position: i + 1,
      kind,
      text: line.text?.trim() || null,
      quantity,
      unitPriceMinor: unit,
      amountMinor: amount as number,
      taxCode: line.taxCode.trim(),
      accountId: line.accountId,
      costCenterId: line.costCenterId ?? null,
      projectId: line.projectId ?? null,
      itemId: line.itemId ?? null,
      splitsJson: line.splits !== undefined && line.splits.length > 0 ? JSON.stringify(line.splits) : null,
      statedTaxMinor: line.taxAmountMinor ?? null,
      netMinor: sign * one.netMinor,
      taxMinor: sign * one.taxAmountMinor,
      grossMinor: sign * one.grossMinor,
      payableMinor: sign * one.payableMinor,
      legs,
      deductible: one.vorsteuerDeductible,
      taxKind: one.kind,
    });
  }
  // A discount reduces the base of its own code; a code's base never goes below zero.
  const byCode = new Map<string, number>();
  for (const p of priced) byCode.set(p.taxCode, (byCode.get(p.taxCode) ?? 0) + p.netMinor);
  for (const [code, base] of byCode) {
    if (base < 0) return err('invalid_input', { field: 'lines', reason: 'a discount larger than the lines of its code', taxCode: code });
  }
  const payableMinor = priced.reduce((n, p) => n + p.payableMinor, 0);
  if (payableMinor <= 0) return err('invalid_input', { field: 'lines', reason: 'the lines sum to nothing' });
  const codes = [...new Set(priced.map((p) => p.taxCode))];
  const lines: VatJournalLine[] = [...priced.flatMap((p) => p.legs), { account: payableAccountId, credit: payableMinor }];
  return {
    netMinor: priced.reduce((n, p) => n + p.netMinor, 0),
    taxAmountMinor: priced.reduce((n, p) => n + p.taxMinor, 0),
    grossMinor: priced.reduce((n, p) => n + p.grossMinor, 0),
    payableMinor,
    lines,
    vorsteuerDeductible: priced.some((p) => p.deductible),
    hasInputTax: priced.some((p) => p.taxKind !== 'none'),
    headTaxCode: codes.length === 1 ? (codes[0] as string) : MIXED_TAX_CODE,
    headAccountId: (priced.find((p) => p.kind === 'normal') ?? priced[0] as PricedLine).accountId,
    priced,
  };
}

export interface StoredLine {
  id: string;
  position: number;
  kind: string;
  text: string | null;
  quantity: number | null;
  unit_price_minor: number | null;
  amount_minor: number;
  tax_code: string;
  account_id: string;
  cost_center_id: string | null;
  project_id: string | null;
  item_id: string | null;
  net_minor: number;
  tax_minor: number;
  gross_minor: number;
  po_line_id: string | null;
  receipt_line_id: string | null;
  splits_json?: string | null;
  tax_stated_minor?: number | null;
}

export function storedLines(ctx: WorkspaceContext, vendorBillId: string): StoredLine[] {
  return ctx.store.db
    .prepare('SELECT * FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY position')
    .all(ctx.workspaceId, vendorBillId) as StoredLine[];
}

/** The stored lines as `create_vendor_bill` takes them, for a draft re-priced without new lines. */
export function linesAsInput(rows: readonly StoredLine[]): VendorBillLineInput[] {
  return rows.map((r) => ({
    ...(r.text !== null ? { text: r.text } : {}),
    amountMinor: r.amount_minor,
    ...(r.quantity !== null ? { quantity: r.quantity } : {}),
    ...(r.unit_price_minor !== null ? { unitPriceMinor: r.unit_price_minor } : {}),
    taxCode: r.tax_code,
    ...(typeof r.tax_stated_minor === 'number' ? { taxAmountMinor: r.tax_stated_minor } : {}),
    accountId: r.account_id,
    ...(r.cost_center_id !== null ? { costCenterId: r.cost_center_id } : {}),
    ...(r.project_id !== null ? { projectId: r.project_id } : {}),
    ...(r.item_id !== null ? { itemId: r.item_id } : {}),
    ...(r.splits_json ? { splits: JSON.parse(r.splits_json) as NonNullable<VendorBillLineInput['splits']> } : {}),
    kind: r.kind,
  }));
}

/** Replace a DRAFT's lines (the trigger refuses it on a posted bill). */
export function writeLines(ctx: WorkspaceContext, vendorBillId: string, priced: readonly PricedLine[]): void {
  ctx.store.db.prepare('DELETE FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ?').run(ctx.workspaceId, vendorBillId);
  const insert = ctx.store.db.prepare(
    `INSERT INTO vendor_bill_line (id, workspace_id, vendor_bill_id, position, kind, text, quantity, unit_price_minor, amount_minor, tax_code,
       account_id, cost_center_id, project_id, item_id, net_minor, tax_minor, gross_minor, created_at, splits_json, tax_stated_minor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const p of priced) {
    insert.run(
      ctx.ids.next('vbline'), ctx.workspaceId, vendorBillId, p.position, p.kind, p.text, p.quantity, p.unitPriceMinor, p.amountMinor, p.taxCode,
      p.accountId, p.costCenterId, p.projectId, p.itemId, p.netMinor, p.taxMinor, p.grossMinor, ctx.clock.now(), p.splitsJson, p.statedTaxMinor,
    );
  }
}

export function lineView(r: StoredLine): Record<string, unknown> {
  return {
    id: r.id,
    position: r.position,
    kind: r.kind,
    text: r.text,
    quantity: r.quantity,
    unitPriceMinor: r.unit_price_minor,
    amountMinor: r.amount_minor,
    taxCode: r.tax_code,
    accountId: r.account_id,
    costCenterId: r.cost_center_id,
    projectId: r.project_id,
    itemId: r.item_id,
    netMinor: r.net_minor,
    taxMinor: r.tax_minor,
    grossMinor: r.gross_minor,
    poLineId: r.po_line_id,
    receiptLineId: r.receipt_line_id,
    splits: r.splits_json ? JSON.parse(r.splits_json) : null,
    ...(typeof r.tax_stated_minor === 'number' ? { taxStated: true } : {}),
  };
}

// --- the Einkauf seam ----------------------------------------------------------------------------------------

/**
 * A45 US-A45.3 (kr-line-match): store the purchase-order line and the receipt line a bill line belongs to. Area 06
 * Einkauf decides the match; this stores and shows it. Either id may be null to clear it; the order line must be one
 * of the bill's supplier. Allowed on a posted bill too: the link is no accounting column.
 */
export function linkBillLine(ctx: WorkspaceContext, input: { lineId: string; poLineId?: string | null; receiptLineId?: string | null; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.lineId, 'lineId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (input.poLineId === undefined && input.receiptLineId === undefined) return err('invalid_input', { reason: 'name poLineId or receiptLineId (null clears it)' });
  const scopedKey = JSON.stringify(['link_bill_line', input.lineId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'link_bill_line');
  if (replayed !== undefined) return replayed;
  const line = ctx.store.db
    .prepare('SELECT l.id, l.vendor_bill_id, b.contact_id FROM vendor_bill_line l JOIN vendor_bill b ON b.id = l.vendor_bill_id AND b.workspace_id = l.workspace_id WHERE l.workspace_id = ? AND l.id = ?')
    .get(ctx.workspaceId, input.lineId) as { id: string; vendor_bill_id: string; contact_id: string } | undefined;
  if (line === undefined) return err('not_found', { lineId: input.lineId });
  if (typeof input.poLineId === 'string') {
    const po = ctx.store.db
      .prepare('SELECT o.supplier_contact_id AS contact_id FROM po_line pl JOIN purchase_order o ON o.id = pl.po_id AND o.workspace_id = pl.workspace_id WHERE pl.workspace_id = ? AND pl.id = ?')
      .get(ctx.workspaceId, input.poLineId) as { contact_id: string } | undefined;
    if (po === undefined) return err('not_found', { field: 'poLineId', poLineId: input.poLineId });
    // Over the merge IDENTITY: an order of the merged-away supplier is still the same supplier's.
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, line.contact_id)?.id ?? line.contact_id);
    if (!identity.includes(po.contact_id)) return err('invalid_input', { field: 'poLineId', reason: 'an order line of another supplier' });
  }
  if (typeof input.receiptLineId === 'string') {
    const rl = ctx.store.db.prepare('SELECT 1 AS p FROM goods_receipt_doc_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.receiptLineId);
    if (rl === undefined) return err('not_found', { field: 'receiptLineId', receiptLineId: input.receiptLineId });
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'link_bill_line', () => {
    ctx.store.db
      .prepare(
        `UPDATE vendor_bill_line SET po_line_id = CASE WHEN ? THEN ? ELSE po_line_id END, receipt_line_id = CASE WHEN ? THEN ? ELSE receipt_line_id END
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(input.poLineId !== undefined ? 1 : 0, input.poLineId ?? null, input.receiptLineId !== undefined ? 1 : 0, input.receiptLineId ?? null, ctx.workspaceId, line.id);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: line.vendor_bill_id, action: 'link_line', actor: ctx.actor, at: ctx.clock.now() });
    const row = ctx.store.db.prepare('SELECT * FROM vendor_bill_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.id) as StoredLine;
    return ok({ lineId: line.id, vendorBillId: line.vendor_bill_id, line: lineView(row) });
  });
}
