/** What an answered act did beside what was asked, in words: a price that moved, an order that is open again. */
import { formatDate, type useT } from '../../../i18n';
import { questionWords } from '../issueQuestions';
import type { EngineWarning, Told } from './draftTypes';
import { amountText, quantityText } from './figures';
import { missingWords } from './MissingContainers';

/**
 * Every warning a verb of a draft or an issue can answer, and where the page says it. A code nobody decided on fails
 * `tell.test.ts`, which reads them from the engine. `toast`: with the act, beside the way back. `note`: on the line or
 * the customer, until it is touched. `paper`: before the issue. `issued`: on the issued document.
 */
export const WHERE: Readonly<Record<string, readonly ('toast' | 'note' | 'paper' | 'issued')[] | { silent: string }>> = {
  order_released: ['toast'],
  order_reduced: ['toast'],
  exceeds_order: ['toast'],
  time_released: ['toast'],
  time_already_billed: ['toast'],
  expense_already_billed: ['toast'],
  sources_open_again: ['toast'],
  sources_stay_billed: ['toast'],
  sources_stay_closed: ['toast'],
  sources_can_be_given_back: ['toast'],
  sources_billed_again: ['toast'],
  quote_rest_closed: ['toast'],
  supply_date_set: ['toast'],
  source_gone_on_draft: ['toast'],
  source_gone_on_invoice: ['toast'],
  discount_kept: ['toast'],
  discount_rounded_away: ['toast'],
  price_kept: ['note'],
  price_rounded: ['note', 'issued'],
  unit_factor_moved: ['note'],
  period_spans_proposed_rate_change: ['note', 'issued'],
  contact_merged: ['note'],
  contact_archived: ['note'],
  // D343: on the customer when the draft is made, where an archived one is named too.
  customer_blocked: ['note'],
  customer_inactive: ['note'],
  customer_paused: ['note'],
  customer_late: ['note'],
  customer_over_limit: ['note'],
  customer_limit_incomplete: ['note'],
  vat_number_missing: ['paper'],
  supplier_address_missing: ['paper'],
  recipient_address_missing: ['paper'],
  billing_info_left_out: ['paper'],
  characters_not_printable: ['paper'],
  issue_refused: ['paper'],
  payment_part_shortened: ['paper'],
  logo_not_drawable: ['paper'],
  agreed_price_differs: ['issued'],
  due_before_issue: ['issued'],
  supply_date_far: ['issued'],
  possible_duplicate: ['issued'],
  reference_missing: ['issued'],
  cost_centre_missing: ['issued'],
  price_change_unexplained: ['issued'],
  recipient_missing: { silent: 'the chip «Kunde fehlt» in the head, and Ausstellen leads there' },
  price_open: { silent: 'the chip «ohne Preis» in the head, and Ausstellen leads there' },
  uncoded_line_not_in_vat_return: { silent: 'the issued document says it with its own ways out (DocumentDetail)' },
  invoice_cleared_by_disposal: { silent: 'the credit note says it from its own answer (clearedByDisposalOf)' },
  more_than_agreed: { silent: 'calling off or changing a sales order only; that page names the agreement (SalesOrders.tsx)' },
  lot_short_dated: { silent: 'issuing a delivery note only; that dialog asks for the reason (DeliverDialog.tsx)' },
  expires_before_due: { silent: 'naming the lots of an order line only (sales_order_reserve_lots); no document is open' },
  lot_too_short: { silent: 'naming the lots of an order line only (sales_order_reserve_lots); no document is open' },
  displaces_planned: { silent: 'naming the lots of an order line only (sales_order_reserve_lots); no document is open' },
  ship_day_old: { silent: 'issuing a delivery note only; that dialog asks for the reason (DeliverDialog.tsx)' },
  more_than_free: { silent: 'confirming or changing a sales order only; that page names the items (SalesOrders.tsx)' },
  ceiling_cut: { silent: 'as entries_overlap; the line itself says what the Kostendach took off' },
  ceiling_held: { silent: 'as entries_overlap; the hours left out stay in «Nicht verrechnet»' },
  over_ceiling: { silent: 'as entries_overlap; a person chose to bill past the Kostendach' },
  ceiling_other_currency: { silent: 'as over_ceiling; the hours are in another currency than their Kostendach' },
  past_ceiling: ['toast', 'issued'],
  ceiling_note_differs: ['toast', 'issued'],
  containers_missing: ['issued'],
  entries_overlap: { silent: 'only drafting an invoice from hours answers it, never a save or an issue here; «Nicht verrechnet» names the pairs before the draft is made (Unbilled.tsx)' },
  billed_not_as_agreed: { silent: 'changing a sales order or cancelling a credit note, never a draft or an issue; both pages get the words with the column of the discount (D04.3a)' },
  quote_line_left: { silent: 'only a save whose lines do not say which stored line they are (an agent, an import); this page names every line, a new one as `id: null`' },
  travel_not_billed: { silent: 'only drafting an invoice from hours answers it, never a save or an issue here; «Nicht verrechnet» names the travel beside the selected hours before the draft is made (Unbilled.tsx)' },
  not_frozen_at_send: { silent: 'the sheet of a quote sent before quotes kept their paper; nobody can act on it, an agent reads it in `document_sheet`' },
  item_not_kept_here: { silent: 'purchases and stock only; no draft of a sale answers it' },
};
/** `code:` in the engine beside those: why a payment part is missing (the readiness chip names it), never a warning. */
export const NOT_WARNINGS: ReadonlySet<string> = new Set(['swiss_qr_payload_too_long', 'unknown', 'credit_note_has_no_payment_part', 'needs_qr_iban', 'unsupported_currency', 'zero_total', 'document_cancelled']);

const saidAt = (w: EngineWarning, place: 'toast' | 'note' | 'paper' | 'issued'): w is EngineWarning & { code: string } => {
  const where = WHERE[w.code ?? ''];
  return Array.isArray(where) && where.includes(place);
};

type UnitWord = (unit: unknown) => string;

export function tellWords(t: ReturnType<typeof useT>, told: Told, added: boolean, unit: UnitWord): string[] {
  const out: string[] = [];
  const carried = new Set(told.priceConverted.map((c) => c.lineId));
  for (const c of told.priceConverted) if (c.exact === true) out.push(t('beleg.told.converted', { n: c.position, before: `${amountText(c.beforeMinor as number)} / ${unit(c.fromUnit)}`, after: `${amountText(c.afterMinor as number)} / ${unit(c.toUnit)}` }));
  const moved = added ? [] : told.repriced.filter((r) => !carried.has(r.lineId) && typeof r.afterMinor === 'number' && r.beforeMinor !== r.afterMinor);
  const one = moved[0];
  if (moved.length === 1 && one !== undefined) out.push(t('beleg.told.repriced', { n: one.position, before: one.beforeMinor == null ? '–' : amountText(one.beforeMinor), after: amountText(one.afterMinor as number) }));
  else if (moved.length > 1) out.push(t('beleg.told.repricedMany', { n: moved.length }));
  const seen = new Set<string>();
  for (const w of told.warnings) {
    if (!saidAt(w, 'toast') || seen.has(w.code)) continue;
    seen.add(w.code);
    out.push(t(`beleg.told.${w.code}`, { n: Number(w.count ?? (Array.isArray(w.lines) ? w.lines.length : 1)), number: String(w.number ?? '') }));
  }
  return out;
}

const linesOf = (w: EngineWarning) => (Array.isArray(w.lines) ? (w.lines as Record<string, unknown>[]) : []);

/** What the paper lacks, one sentence each. `asked`: the popup asks for that already. */
export function paperWords(t: ReturnType<typeof useT>, warnings: readonly EngineWarning[], asked: ReadonlySet<string>): string[] {
  return warnings.filter((w) => saidAt(w, 'paper') && !asked.has(w.code)).map((w) => t(`beleg.paper.${w.code ?? ''}`, { characters: Array.isArray(w.characters) ? w.characters.join(' ') : '' }));
}

/** What issuing told, said on the issued document. */
export function issuedWords(t: ReturnType<typeof useT>, warnings: readonly EngineWarning[], unit: UnitWord): string[] {
  const per = (price: unknown, u: unknown) => `${amountText(price as number)} / ${unit(u)}`;
  return warnings.flatMap((w) => {
    if (!saidAt(w, 'issued')) return [];
    const asked = questionWords(t, [w]);
    // Issued with a reason, it was asked and answered: the reason stands in the history.
    if (asked.length > 0) return w.overrideReason === undefined ? asked : [];
    if (w.code === 'period_spans_proposed_rate_change') return [t('beleg.issued.period_spans_proposed_rate_change', { n: Number(w.position ?? 0), date: formatDate(String(w.proposedFrom ?? '')) })];
    if (w.code === 'price_rounded') return linesOf(w).map((l) => t('beleg.issued.price_rounded', { n: Number(l.position ?? 0), before: per(l.beforeMinor, l.fromUnit), after: per(l.afterMinor, l.toUnit) }));
    if (w.code === 'ceiling_note_differs') return [t('beleg.issued.ceiling_note_differs', { n: Number(w.position ?? 0) })];
    if (w.code === 'containers_missing') return [missingWords(t, (w.containers as { needed: number; standing: number }[]).reduce((n, c) => n + c.needed - c.standing, 0))];
    if (w.code === 'past_ceiling') return [t('beleg.issued.past_ceiling', { project: String(w.projectName ?? ''), amount: amountText(w.pastMinor as number) })];
    return linesOf(w).map((l) => `${t(l.agreedOn === 'quote' ? 'beleg.issued.quote' : 'beleg.issued.agreed')}: ${deviationWords(t, l)}`);
  });
}

/** «Position 2: Preis 90.00 statt 100.00». */
export function deviationWords(t: ReturnType<typeof useT>, d: Record<string, unknown>): string {
  const n = Number(d.position ?? 0);
  const value = (v: unknown): string => (v === null || v === undefined || v === '' ? '–' : (d.field === 'unitPriceMinor' || d.field === 'amountMinor' || d.field === 'discount') && typeof v === 'number' ? amountText(v) : (d.field === 'quantityMilli' || d.field === 'chargeAllocation') && typeof v === 'number' ? quantityText(v) : String(v));
  if (d.field === 'itemId') return t('beleg.differs.itemId', { n });
  if (d.field === 'deliveryNote') return t('beleg.differs.deliveryNote', { n, note: String(d.invoice ?? '') });
  return t('beleg.differs.line', { n, field: t(`beleg.differs.field.${String(d.field)}`), invoice: value(d.invoice), order: value(d.order) });
}

/** Two words where it happened, the rest on hover; they stay until the line is touched again. */
export interface Note {
  text: string;
  tip: string;
}
/** How many of the main unit one unit holds, as a line's factor names it: 12, or 0.5. */
const holds = (f: unknown): string => {
  const { num, den } = f as { num: number; den: number };
  return den === 1 ? String(num) : quantityText(Math.round((num * 1000) / den));
};

/** Notes by line id; the customer's stand under `customer`. */
export type Notes = Readonly<Record<string, Note>>;

export function notesOf(t: ReturnType<typeof useT>, told: Told, unit: UnitWord, lines: readonly { id: string; position: number }[] = []): Notes {
  const out: Record<string, Note> = {};
  const add = (id: unknown, code: string, params: Record<string, string>) => {
    if (typeof id === 'string') out[id] = { text: t(`beleg.note.${code}.text`), tip: t(`beleg.note.${code}.tip`, params) };
  };
  for (const k of told.priceKept) add(k.lineId, 'calculated_kept', { price: typeof k.priceMinor === 'number' ? amountText(k.priceMinor) : '' });
  for (const w of told.warnings) {
    if (w.code === 'contact_merged' || w.code === 'contact_archived' || w.code?.startsWith('customer_') === true) add('customer', w.code, {});
    if (w.code === 'period_spans_proposed_rate_change') add(lines.find((l) => l.position === w.position)?.id, w.code, { date: formatDate(String(w.proposedFrom ?? '')) });
    for (const l of linesOf(w)) {
      if (w.code === 'price_kept') add(l.lineId, 'price_kept', { price: amountText(l.priceMinor as number), from: unit(l.fromUnit), to: unit(l.toUnit) });
      if (w.code === 'unit_factor_moved') add(l.lineId, 'unit_factor_moved', { unit: unit(l.unit), before: holds(l.from), now: holds(l.to) });
      if (w.code === 'price_rounded') {
        const more = l.differenceMinor as number;
        add(l.lineId, 'price_rounded', { before: `${amountText(l.beforeMinor as number)} / ${unit(l.fromUnit)}`, after: `${amountText(l.afterMinor as number)} / ${unit(l.toUnit)}`, difference: `${more > 0 ? '+' : ''}${amountText(more)}` });
      }
    }
  }
  return out;
}
