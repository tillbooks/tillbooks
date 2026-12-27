/**
 * A07 US-A07.14 (`vat-table`, lane erp-vat, 23.12.2026): the bookings behind the return as one CSV table.
 *
 * NO FIGURE IS MADE HERE. The rows are `computeVatReturn`'s own `bookingLines`, noted by the pass that sums the Ziffern, so per
 * Ziffer they add up to the return to the Rappen. This module adds the words (date, reference, text, counterparty, account)
 * and writes the file. A refusal of the return is the refusal of the table.
 *
 * A pure read: §H-TENANT on every query, nothing stored, and nothing sent.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { entryTextFor } from '../settlement/entryText.js';
import { formulaSafe } from '../tabular/formulaSafe.js';
import { filingPeriodsOfYear, formLineLabel } from './abrechnung.js';
import { keptPeriodsThatDiffer, vatReturnFor } from './returnReaders.js';
import type { VatBookingLine, VatReturnLine } from './abrechnung.js';
import { BOXES_IN_200, boxSign, type VatBoxEntry } from './boxEntries.js';
import { counterpartyOf, receiptCountsOf, spanOf } from './dueExtension.js';
import { taxedByFlatRate } from './flatRate.js';

/** The derived totals of the form, each with the Ziffern whose bookings stand behind it. */
const DERIVED: Readonly<Record<string, string>> = {
  '289': '220-280',
  '299': '200, 220-280',
  '399': '302-383',
  '479': '400-420',
  '500': '399, 479',
  '510': '399, 479',
};

const HEADER = [
  'Ziffer', 'Bezeichnung', 'Datum', 'Leistungsdatum', 'Beleg', 'Text', 'Gegenpartei', 'Konto', 'Kontoname',
  'MWST-Code', 'Satz %', 'Umsatz', 'Steuer', 'Währung', 'Belege', 'Buchung',
] as const;

export interface VatBookingsExportInput {
  periodStart: unknown;
  periodEnd: unknown;
  code?: unknown;
  format?: unknown;
}

function cell(v: string | number | null): string {
  const raw = v === null ? '' : String(v);
  const t = formulaSafe(raw);
  return /[";\n\r]/.test(t) || t !== raw ? `"${t.replace(/"/g, '""')}"` : t;
}

/** Integer hundredths (Rappen, basis points) as a decimal with a point. */
function hundredths(n: number): string {
  const abs = Math.abs(n);
  return `${n < 0 ? '-' : ''}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** The filing period these exact days are, or the days themselves. */
function nameOf(ctx: WorkspaceContext, start: string, end: string): string {
  const filing = filingPeriodsOfYear(ctx, start.slice(0, 4));
  if (!('needsConfig' in filing)) {
    for (const label of filing.labels) {
      const span = spanOf(label);
      if (span !== null && span.start === start && span.end === end) return label;
    }
  }
  return `${start}-bis-${end}`;
}

export function exportVatBookings(ctx: WorkspaceContext, input: VatBookingsExportInput): Result {
  const { code, format } = input;
  if (code !== undefined && typeof code !== 'string') return err('invalid_input', { field: 'code', expected: 'string' });
  if (format !== undefined && format !== 'csv') return err('invalid_input', { field: 'format', supported: ['csv'] });

  // The return judges the two days itself.
  const model = vatReturnFor(ctx, 'vat_bookings_export', { periodStart: input.periodStart as string, periodEnd: input.periodEnd as string, perLine: true });
  if (!model.ok) return model;
  const periodStart = model.periodStart as string;
  const periodEnd = model.periodEnd as string;
  const saldo = taxedByFlatRate(model.method);
  // The Saldo form adds other lines up in 479 (Steueranrechnung) than the effektiv one (Vorsteuer).
  if (code !== undefined && Object.hasOwn(DERIVED, code)) return err('derived_total', { code, addsUp: saldo && code === '479' ? '470-471' : DERIVED[code] });
  const formLines = model.lines as VatReturnLine[];
  const all = model.bookingLines as VatBookingLine[];
  // US-A07.17: a figure a person entered has no booking, so it stands as a row of its own with its note, on every Ziffer it is
  // part of (225, 235 and 280 raise 200 as well). Without it the rows would not sum to the return.
  const typed = ((model.entered as VatBoxEntry[] | undefined) ?? []).flatMap((e) => {
    const sign = boxSign(e.code, saldo);
    const row = { code: e.code, note: e.note, baseMinor: sign.base * e.amountMinor, taxMinor: sign.tax === 0 ? null : sign.tax * e.amountMinor };
    return BOXES_IN_200.includes(e.code) ? [{ ...row, code: '200' }, row] : [row];
  });
  if (code !== undefined && !all.some((l) => l.code === code) && !formLines.some((l) => l.code === code)) return err('not_found', { code });

  const lines = code === undefined ? all : all.filter((l) => l.code === code);
  const headOf = ctx.store.db.prepare('SELECT date, ref, description FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const textFor = entryTextFor(ctx);
  const receipts = receiptCountsOf(ctx, [...new Set(lines.map((l) => l.entryId))]);
  const heads = new Map<string, { date: string; ref: string | null; text: string | null; counterparty: string | null }>();
  for (const { entryId } of lines) {
    if (heads.has(entryId)) continue;
    const h = headOf.get(ctx.workspaceId, entryId) as { date: string; ref: string | null; description: string | null };
    heads.set(entryId, { date: h.date, ref: h.ref, text: textFor(entryId, h.description), counterparty: counterpartyOf(ctx, entryId) });
  }

  const currency = baseCurrencyOf(ctx);
  // By Ziffer, then by day; the sort is stable, so the lines of one booking keep their order.
  const sorted = [...lines].sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    const da = heads.get(a.entryId)!.date;
    const db = heads.get(b.entryId)!.date;
    return da < db ? -1 : da > db ? 1 : a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0;
  });
  const sums = new Map<string, { code: string; rows: number; baseMinor: number; taxMinor: number | null }>();
  const add = (l: { code: string; baseMinor: number; taxMinor: number | null }): void => {
    const sum = sums.get(l.code) ?? { code: l.code, rows: 0, baseMinor: 0, taxMinor: l.taxMinor === null ? null : 0 };
    sum.rows += 1;
    sum.baseMinor += l.baseMinor;
    if (sum.taxMinor !== null) sum.taxMinor += l.taxMinor ?? 0;
    sums.set(l.code, sum);
  };
  const booked = sorted.map((l) => {
    const h = heads.get(l.entryId)!;
    add(l);
    const text = [
      l.code, formLineLabel(l.code, saldo), h.date, l.supplyDate, h.ref, h.text, h.counterparty, l.accountNumber, l.accountName,
      l.taxCode, l.rateBp === null ? null : hundredths(l.rateBp), hundredths(l.baseMinor), l.taxMinor === null ? null : hundredths(l.taxMinor),
      currency, receipts.get(l.entryId) ?? 0, l.entryId,
    ].map(cell).join(';');
    return { code: l.code, text };
  });
  const byHand = typed.filter((l) => code === undefined || l.code === code).map((l) => {
    add(l);
    const text = [
      l.code, formLineLabel(l.code, saldo), null, null, null, l.note, null, null, null,
      null, null, hundredths(l.baseMinor), l.taxMinor === null ? null : hundredths(l.taxMinor), currency, null, null,
    ].map(cell).join(';');
    return { code: l.code, text };
  });
  // The list is today's bookings. Where a filed period of these days shows other figures than they give, the file says so.
  const differing = keptPeriodsThatDiffer(ctx, { periodStart, periodEnd });
  const keptLine = differing.length === 0 ? [] : [cell(`Eingereicht mit anderen Zahlen: ${differing.join(', ')}. Diese Liste zeigt die Buchungen von heute.`)];
  // By Ziffer, a Ziffer's bookings before the figures entered by hand (the sort is stable).
  const rows = [...booked, ...byHand].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)).map((r) => r.text);

  return ok({
    filename: `mwst-buchungen-${nameOf(ctx, periodStart, periodEnd)}${code === undefined ? '' : `-ziffer-${code}`}.csv`,
    mime: 'text/csv',
    periodStart,
    periodEnd,
    method: model.method,
    currency,
    rows: rows.length,
    sums: [...sums.values()].sort((a, b) => (a.code < b.code ? -1 : 1)),
    // The Saldo Ziffern: their tax is one rounding over the period's turnover, so no booking carries a share of it.
    taxPerPeriod: saldo ? formLines.filter((l) => l.code.startsWith('32') || l.code.startsWith('33')).map((l) => ({ code: l.code, taxMinor: l.taxMinor })) : [],
    ...(differing.length === 0 ? {} : { keptDiffers: differing }),
    csv: `${[HEADER.join(';'), ...rows, ...keptLine].join('\r\n')}\r\n`,
  });
}
