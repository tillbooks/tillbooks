/**
 * A07 §12 (lane erp-vat, 23.12.2026): what the VAT return gained beside the form. Defined here and spread into `ACTIONS` as
 * ONE line (the `closingActions` precedent), so sessions appending to the registry at once collide over a line, not a block.
 */

import type { ActionDef, ActionInput } from './registry.js';
import type { ChecklistActionHelpers } from './checklist-actions.js';
import { takeBackVatBox, enterVatBox, exportVatBookings, setVatFilingRhythm, VAT_FILING_RHYTHMS, VAT_PERIOD_LABEL_PATTERN, type VatFilingRhythmInput, type VatBookingsExportInput, type VatBoxAddInput } from '../core/vat/index.js';
import { vatRateChange, type VatRateChangeInput } from '../core/vat/rateChange.js';

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

const DAY = (description: string) => ({ type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description });

export function vatReturnActions(h: ChecklistActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema } = h;
  return [
    ctxAction(
      'vat_bookings_export',
      'read',
      "Die Buchungen hinter der MWST-Abrechnung als Tabelle: every booked line of a period with the Ziffer it reports on, as one CSV file (semicolon separated, amounts in francs with a point): Ziffer, wording, date, supply date, reference, text, counterparty, account, tax code, rate, turnover, tax, currency, number of receipts, booking id. The rows are vat_return's own figures, so per Ziffer they sum to it; sums carries those sums. Ziffer 200 repeats the turnover of the Ziffern below it and the Bezugsteuer stands in 383 and in 400 or 405, as on the form: filter by Ziffer, never add up the whole column. Under Saldo the rows of 322/323 (332/333 before 2025) hold turnover including tax and no tax, because the flat rate is applied once per period: taxPerPeriod names that tax. code narrows the file to one Ziffer. Returns { filename, mime, csv, rows, sums, taxPerPeriod, method, currency }. Refuses what vat_return refuses, derived_total for a total of the form (289, 299, 399, 479, 500, 510) and not_found for a Ziffer without a figure. The per-Ziffer totals are export_vat, the file for the ESTV is vat_export_ech0217. Pure read.",
      ctxSchema(
        {
          periodStart: DAY('First day of the reported period, ISO YYYY-MM-DD (inclusive).'),
          periodEnd: DAY('Last day of the reported period, ISO YYYY-MM-DD (inclusive).'),
          code: { type: 'string', description: 'Only this Ziffer of vat_return (e.g. 303, 400).' },
          format: { type: 'string', enum: ['csv'], description: 'csv, the only format.' },
        },
        ['periodStart', 'periodEnd'],
      ),
      (ctx, input) => exportVatBookings(ctx, as<VatBookingsExportInput>(input)),
    ),
    ctxAction(
      'vat_box_add',
      'write:reversible:statutory',
      "Betrag in eine Ziffer eintragen: put a figure no booking reaches into the VAT return of one filing period, with a note. The setting vat.entered_boxes must be on (off by default: vat_boxes_off). Boxes under effektiv: 205 opted turnover, 225 Meldeverfahren, 280 Diverses (the value of land), 410 Einlageentsteuerung, 415 Vorsteuerkorrektur, 420 Vorsteuerkürzung, 900 subsidies, 910 donations and other flows. Under Saldosteuersatz, from 2025: 225, 280, 415, 900, 910, with 225 and 280 including tax. 235 is not offered: a discount already taken off the turnover needs no declaration, and any other is booked with its tax code, which lowers the turnover and the tax. Any other box refuses box_not_on_form. amountMinor is in Rappen in the direction of the box: a Vorsteuerkorrektur of CHF 1'976 is 197600, and the return shows it with a minus; a negative amount takes back an earlier figure. 225 and 280 raise Ziffer 200 and 289 alike, so 299 and the tax stay: enter only what the bookings of the period do not already declare. 410 raises the input tax, 415 and 420 lower it, 415 under Saldo raises the tax due; 205, 900 and 910 change no total. It books nothing: under effektiv book a correction of the input tax as well (1170 or 1171, no tax code), or the settlement and the yearly reconciliation show the difference; under Saldosteuersatz do not, because no input tax account may move there (saldo_input_vat_booked). note says what it is (at most 200 characters; for 280 at most 50 together, because the file carries it). Several figures in one box add up. Refuses period_filed, not_a_filing_period and, under vat.ready_period_booking = refuse, vat_return_ready. vat_return lists the standing figures under entered. Never fill a box without the person's figure.",
      ctxSchema(
        {
          period: { type: 'string', pattern: VAT_PERIOD_LABEL_PATTERN, description: 'Period label as vat_periods lists it.' },
          code: { type: 'string', enum: ['205', '225', '280', '410', '415', '420', '900', '910'], description: 'The Ziffer of the form.' },
          amountMinor: { type: 'integer', description: 'Rappen, in the direction of the box, not 0.' },
          note: { type: 'string', description: 'What the figure is and where it comes from.' },
          idempotencyKey: { type: 'string' },
        },
        ['period', 'code', 'amountMinor', 'note', 'idempotencyKey'],
      ),
      (ctx, input) => enterVatBox(ctx, as<VatBoxAddInput>(input)),
    ),
    ctxAction(
      'vat_box_remove',
      'write:reversible:statutory',
      'Eingetragenen Betrag entfernen: take a figure of vat_box_add out of its VAT return, by the id vat_return lists under entered. The row stays in the history with who took it away. Works also while vat.entered_boxes is off. Refuses period_filed, not_found and, under vat.ready_period_booking = refuse, vat_return_ready.',
      ctxSchema({ id: { type: 'string', description: 'The id of the figure.' }, idempotencyKey: { type: 'string' } }, ['id', 'idempotencyKey']),
      (ctx, input) => takeBackVatBox(ctx, as<{ id: unknown; idempotencyKey: unknown }>(input)),
    ),
    ctxAction(
      'vat_filing_rhythm_set',
      'write:correctable:statutory',
      "Abrechnungsperiode festlegen: record how often the ESTV lets this company file its VAT return, from a day on. rhythm: statutory (the default of a book without a record: quarterly, half-yearly under Saldosteuersatz, MWSTG Art. 35 Abs. 1), monthly (on application, with a regular Vorsteuerüberschuss, effektiv only) or annual (on application, up to CHF 5'005'000 taxable turnover a year, every method, Art. 35 Abs. 1bis). validFrom: 1 January for annual, the first day of a calendar quarter for the others, from 2025-01-01. vat_periods lists YYYY-Mnn or YYYY-Y from that day, and the return, the ESTV file, the due date, the settlement, the filing seal and the checklists follow. It holds until the next recorded change; to move a recorded change to another day name its old one in replaces. dropped names the changes that go with it: one recorded for the same day, one that would cut a year, one that changes nothing any more. undo is the call { rhythm, validFrom, replaces? } that restores exactly what stood before, or null. Nothing is overwritten. Records a grant and never judges it: ask for the decision of the ESTV before you set it. Refuses rhythm_not_for_method (monthly under Saldo), period_filed (a period from that day on is already filed; period names the last one), not_found (no change recorded for replaces), needs_vat_config, and invalid_input with a reason (before_2025, quarter_start, year_start, cuts_annual_period). Answers { rhythm, validFrom, changed, dropped, undo }. The instalments of an annual filer are set and invoiced by the ESTV (Art. 86a); TILL computes none.",
      ctxSchema(
        {
          rhythm: { type: 'string', enum: [...VAT_FILING_RHYTHMS], description: 'How the company files from validFrom on.' },
          validFrom: DAY('First day of the first period filed this way, ISO YYYY-MM-DD.'),
          replaces: DAY('The first day of a recorded change this one takes the place of.'),
          idempotencyKey: { type: 'string' },
        },
        ['rhythm', 'validFrom', 'idempotencyKey'],
      ),
      (ctx, input) => setVatFilingRhythm(ctx, as<VatFilingRhythmInput>(input)),
    ),
    ctxAction(
      'vat_rate_change',
      'read',
      "Neuer MWST-Satz, was ist betroffen: the open offers, invoices, orders, Serien and Mandate that reach the day a new VAT rate starts. effectiveFrom is that day (after today); normalBp, reducedBp and accommodationBp are the rates from it in basis points (850 is 8.5%), and one left out stays as it is. Without effectiveFrom the next change on TILL's rate table is taken, or change is null when there is none; a day the table does not know needs at least one rate (no_rate_given). currentRates are today's. Per record, tax code and reason one row: { kind (quote, invoice, order the document, sales_order the order with positions, series, mandate), id, label, status, contactId, contactName, reason, from, to, taxCode, oldRateBp, newRateBp, currency, netMinor, taxDifferenceMinor }. reason: from_change is performed on or after the day, spans runs across it (no taxDifferenceMinor, the split is not in the books), no_date has no Leistungsdatum. An order counts what is neither invoiced nor shipped; a Serie and a Mandat count the first period still to bill that reaches the day; an invoice is listed only when its own dates reach the day. rows holds up to limit (200, at most 1000), total and counts say how many there are. Changes nothing: TILL prices every line by its Leistungsdatum once a rate is on its table. Pure read.",
      ctxSchema({
        effectiveFrom: DAY('First day of the new rate, ISO YYYY-MM-DD, after today. Default: the next change on the rate table.'),
        normalBp: { type: 'integer', minimum: 0, maximum: 10000, description: 'Normalsatz from that day, in basis points (850 is 8.5%).' },
        reducedBp: { type: 'integer', minimum: 0, maximum: 10000, description: 'Reduzierter Satz from that day, in basis points.' },
        accommodationBp: { type: 'integer', minimum: 0, maximum: 10000, description: 'Sondersatz Beherbergung from that day, in basis points.' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Rows to return (default 200).' },
      }),
      (ctx, input) => vatRateChange(ctx, as<VatRateChangeInput>(input)),
    ),
  ];
}
