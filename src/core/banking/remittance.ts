/**
 * D237 (area 07 Kreditoren und Zahlungen), row kr-pay-remittance: the Zahlungsavis. For a payment run whose file was
 * made (`generated`) or that the bank executed (`paid`), one advice per supplier: the bills the transfer settles, the
 * part paid and the Skonto taken of each, the reference, the execution date and the total, with a plain text in the
 * supplier's correspondence language (de-CH, en, fr-CH, it-CH; a supplier without one gets de-CH).
 *
 * US-A18.24: a credit note the run set off stands behind its bill with number, date and amount, and a bill the credits cover
 * whole is listed although nothing was transferred for it: the advice is how a supplier learns of a set-off (OR 124). A
 * set-off taken back since is not claimed any more.
 *
 * A read: it writes nothing and sends nothing. The text is what a person or an agent puts in a mail or on paper; the
 * amounts are the run's frozen items, so an advice re-reads the same after a rename or an erasure (the creditor name
 * is the item's snapshot). A run of set-offs alone (`set_off`, US-A18.25) has its advice at once. A draft run is refused `not_generated`: its amounts can still change.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { resolveContactRef } from '../sales/contact.js';
import { formatAmount } from '../drafting/draft.js';
import { readVendorBillRow } from '../purchase/reads.js';
import { setOffStands, setOffsOfRun } from '../purchase/runSetOffs.js';

type Lang = 'de-CH' | 'en' | 'fr-CH' | 'it-CH';

const TEXT: Record<
  Lang,
  {
    greeting: string;
    intro: (date: string) => string;
    /** Instead of `intro` when credit notes cover every bill of this supplier. */
    introSetOff: string;
    bill: string;
    skonto: string;
    credit: (number: string | null, date: string) => string;
    nothing: string;
    total: string;
    closing: string;
  }
> = {
  'de-CH': {
    greeting: 'Guten Tag',
    intro: (date) => `Wir haben am ${date} folgende Rechnungen bezahlt:`,
    introSetOff: 'Wir haben folgende Rechnungen mit Ihren Gutschriften verrechnet:',
    bill: 'Rechnung',
    skonto: 'Skonto',
    credit: (n, d) => `verrechnet mit Gutschrift ${n === null ? '' : `${n} `}vom ${d}`,
    nothing: 'nichts überwiesen',
    total: 'Total überwiesen',
    closing: 'Freundliche Grüsse',
  },
  en: {
    greeting: 'Hello',
    intro: (date) => `On ${date} we paid the following invoices:`,
    introSetOff: 'We set the following invoices off against your credit notes:',
    bill: 'Invoice',
    skonto: 'cash discount',
    credit: (n, d) => `set off against credit note ${n === null ? '' : `${n} `}of ${d}`,
    nothing: 'nothing transferred',
    total: 'Total transferred',
    closing: 'Kind regards',
  },
  'fr-CH': {
    greeting: 'Bonjour',
    intro: (date) => `Le ${date}, nous avons payé les factures suivantes :`,
    introSetOff: 'Nous avons compensé les factures suivantes avec vos notes de crédit :',
    bill: 'Facture',
    skonto: 'escompte',
    credit: (n, d) => `compensation avec la note de crédit ${n === null ? '' : `${n} `}du ${d}`,
    nothing: 'aucun virement',
    total: 'Total viré',
    closing: 'Meilleures salutations',
  },
  'it-CH': {
    greeting: 'Buongiorno',
    intro: (date) => `Il ${date} abbiamo pagato le seguenti fatture:`,
    introSetOff: 'Abbiamo compensato le seguenti fatture con le vostre note di credito:',
    bill: 'Fattura',
    skonto: 'sconto',
    credit: (n, d) => `compensazione con la nota di credito ${n === null ? '' : `${n} `}del ${d}`,
    nothing: 'nessun bonifico',
    total: 'Totale bonificato',
    closing: 'Cordiali saluti',
  },
};

const day = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m === null ? iso : `${m[3]}.${m[2]}.${m[1]}`;
};

export interface PaymentBatchRemittanceInput {
  batchId: string;
  /** One supplier's advice only; absent, every supplier of the run. */
  vendorId?: string;
}

export function paymentBatchRemittance(ctx: WorkspaceContext, input: PaymentBatchRemittanceInput): Result {
  const guard = requireString(input.batchId, 'batchId');
  if (guard) return guard;
  if (input.vendorId !== undefined && typeof input.vendorId !== 'string') return err('invalid_input', { field: 'vendorId' });
  const batch = ctx.store.db
    .prepare('SELECT id, status, execution_date, debtor_name FROM payment_batch WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.batchId) as { id: string; status: string; execution_date: string; debtor_name: string | null } | undefined;
  if (batch === undefined) return err('not_found', { batchId: input.batchId });
  if (batch.status !== 'generated' && batch.status !== 'paid' && batch.status !== 'set_off') {
    return err('not_generated', { batchId: batch.id, status: batch.status, hint: 'an advice is read once the run has its file (generate_pain001) or was paid' });
  }
  const items = ctx.store.db
    .prepare(
      `SELECT pbi.vendor_bill_id, pbi.vendor_id, pbi.amount_minor, pbi.currency, pbi.creditor_iban, pbi.creditor_name,
              pbi.reference_kind, pbi.reference_value, pbi.skonto_minor, pbi.execution_date, pbi.seq,
              vb.vendor_reference, vb.bill_date
         FROM payment_batch_item pbi
         JOIN vendor_bill vb ON vb.id = pbi.vendor_bill_id AND vb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.batch_id = ?
        ORDER BY pbi.seq, pbi.rowid`,
    )
    .all(ctx.workspaceId, batch.id) as {
    vendor_bill_id: string;
    vendor_id: string;
    amount_minor: number;
    currency: string;
    creditor_iban: string;
    creditor_name: string;
    reference_kind: string;
    reference_value: string | null;
    skonto_minor: number | null;
    execution_date: string | null;
    seq: number;
    vendor_reference: string | null;
    bill_date: string;
  }[];

  // A merged supplier's items group under the survivor, so one supplier gets one advice.
  const byVendor = new Map<string, typeof items>();
  for (const it of items) {
    const vendorId = resolveContactRef(ctx, it.vendor_id)?.id ?? it.vendor_id;
    if (input.vendorId !== undefined && vendorId !== (resolveContactRef(ctx, input.vendorId)?.id ?? input.vendorId)) continue;
    const list = byVendor.get(vendorId) ?? [];
    list.push(it);
    byVendor.set(vendorId, list);
  }
  // US-A18.24: the credits set off by this run, and the suppliers whose bills they cover whole.
  const setOffs = setOffsOfRun(ctx, batch.id).filter(setOffStands);
  const paidBills = new Set(items.map((it) => it.vendor_bill_id));
  const coveredByVendor = new Map<string, string[]>();
  for (const id of new Set(setOffs.map((s) => s.vendorBillId))) {
    if (paidBills.has(id)) continue;
    const contactId = readVendorBillRow(ctx, id)?.contact_id as string;
    const vendorId = resolveContactRef(ctx, contactId)?.id ?? contactId;
    if (input.vendorId !== undefined && vendorId !== (resolveContactRef(ctx, input.vendorId)?.id ?? input.vendorId)) continue;
    coveredByVendor.set(vendorId, [...(coveredByVendor.get(vendorId) ?? []), id]);
    if (!byVendor.has(vendorId)) byVendor.set(vendorId, []);
  }
  if (input.vendorId !== undefined && byVendor.size === 0) return err('not_in_batch', { batchId: batch.id, vendorId: input.vendorId });

  const advices = [...byVendor.entries()].map(([vendorId, list]) => {
    const langRow = ctx.store.db.prepare('SELECT lang AS language FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, vendorId) as
      | { language: string | null }
      | undefined;
    const language: Lang = langRow?.language !== undefined && langRow.language !== null && langRow.language in TEXT ? (langRow.language as Lang) : 'de-CH';
    const words = TEXT[language];
    const first = list[0];
    const covered = (coveredByVendor.get(vendorId) ?? []).map((id) => readVendorBillRow(ctx, id) as NonNullable<ReturnType<typeof readVendorBillRow>>);
    const currency = first?.currency ?? (covered[0]?.currency as string);
    const creditsOf = (billId: string) => setOffs.filter((s) => s.vendorBillId === billId);
    const creditText = (billId: string): string =>
      creditsOf(billId)
        .map((s) => `, ${words.credit(s.vendorReference, day(s.creditDate))}: ${formatAmount(s.amountMinor, currency)}`)
        .join('');
    const creditRows = (billId: string) => creditsOf(billId).map((s) => ({ vendorCreditId: s.vendorCreditId, creditReference: s.vendorReference, creditDate: s.creditDate, amountMinor: s.amountMinor }));
    const totalMinor = list.reduce((n, it) => n + it.amount_minor, 0);
    const dates = [...new Set(list.map((it) => it.execution_date ?? batch.execution_date))].sort();
    // A free text may name the credit note, so only a payment reference stands in for a missing bill number.
    const lines = list.map((it) => {
      const skonto = it.skonto_minor ?? 0;
      return `${words.bill} ${it.vendor_reference ?? (it.reference_kind === 'none' ? null : it.reference_value) ?? it.vendor_bill_id} (${day(it.bill_date)}): ${formatAmount(it.amount_minor, it.currency)}${skonto > 0 ? `, ${words.skonto} ${formatAmount(skonto, it.currency)}` : ''}${creditText(it.vendor_bill_id)}`;
    });
    for (const b of covered) lines.push(`${words.bill} ${b.vendor_reference ?? b.id} (${day(b.bill_date)}): ${words.nothing}${creditText(b.id)}`);
    const text = [
      `${words.greeting}`,
      '',
      list.length === 0 ? words.introSetOff : words.intro(dates.map(day).join(', ')),
      '',
      ...lines,
      '',
      ...(list.length === 0 ? [] : [`${words.total}: ${formatAmount(totalMinor, currency)}`, '']),
      words.closing,
      batch.debtor_name ?? '',
    ]
      .join('\n')
      .trimEnd();
    return {
      vendorId,
      creditorName: first?.creditor_name ?? resolveContactRef(ctx, vendorId)?.name ?? null,
      // No transfer to this supplier: credit notes cover every bill of theirs.
      creditorIban: first?.creditor_iban ?? null,
      language,
      currency,
      totalMinor,
      executionDates: dates,
      bills: list.map((it) => ({
        vendorBillId: it.vendor_bill_id,
        vendorReference: it.vendor_reference,
        billDate: it.bill_date,
        amountMinor: it.amount_minor,
        skontoMinor: it.skonto_minor ?? 0,
        referenceKind: it.reference_kind,
        reference: it.reference_value,
        executionDate: it.execution_date ?? batch.execution_date,
        setOffs: creditRows(it.vendor_bill_id),
      })),
      coveredBills: covered.map((b) => ({ vendorBillId: b.id, vendorReference: b.vendor_reference, billDate: b.bill_date, setOffs: creditRows(b.id) })),
      text,
    };
  });
  return ok({ batchId: batch.id, status: batch.status, advices });
}
