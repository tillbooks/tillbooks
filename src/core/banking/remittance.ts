/**
 * D237 (area 07 Kreditoren und Zahlungen), row kr-pay-remittance: the Zahlungsavis. For a payment run whose file was
 * made (`generated`) or that the bank executed (`paid`), one advice per supplier: the bills the transfer settles, the
 * part paid and the Skonto taken of each, the reference, the execution date and the total, with a plain text in the
 * supplier's correspondence language (de-CH, en, fr-CH, it-CH; a supplier without one gets de-CH).
 *
 * A read: it writes nothing and sends nothing. The text is what a person or an agent puts in a mail or on paper; the
 * amounts are the run's frozen items, so an advice re-reads the same after a rename or an erasure (the creditor name
 * is the item's snapshot). A draft run is refused `not_generated`: its amounts can still change.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { resolveContactRef } from '../sales/contact.js';
import { formatAmount } from '../drafting/draft.js';

type Lang = 'de-CH' | 'en' | 'fr-CH' | 'it-CH';

const TEXT: Record<Lang, { greeting: string; intro: (date: string) => string; bill: string; skonto: string; total: string; closing: string }> = {
  'de-CH': {
    greeting: 'Guten Tag',
    intro: (date) => `Wir haben am ${date} folgende Rechnungen bezahlt:`,
    bill: 'Rechnung',
    skonto: 'Skonto',
    total: 'Total überwiesen',
    closing: 'Freundliche Grüsse',
  },
  en: {
    greeting: 'Hello',
    intro: (date) => `On ${date} we paid the following invoices:`,
    bill: 'Invoice',
    skonto: 'cash discount',
    total: 'Total transferred',
    closing: 'Kind regards',
  },
  'fr-CH': {
    greeting: 'Bonjour',
    intro: (date) => `Le ${date}, nous avons payé les factures suivantes :`,
    bill: 'Facture',
    skonto: 'escompte',
    total: 'Total viré',
    closing: 'Meilleures salutations',
  },
  'it-CH': {
    greeting: 'Buongiorno',
    intro: (date) => `Il ${date} abbiamo pagato le seguenti fatture:`,
    bill: 'Fattura',
    skonto: 'sconto',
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
  if (batch.status !== 'generated' && batch.status !== 'paid') {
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
  if (input.vendorId !== undefined && byVendor.size === 0) return err('not_in_batch', { batchId: batch.id, vendorId: input.vendorId });

  const advices = [...byVendor.entries()].map(([vendorId, list]) => {
    const langRow = ctx.store.db.prepare('SELECT lang AS language FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, vendorId) as
      | { language: string | null }
      | undefined;
    const language: Lang = langRow?.language !== undefined && langRow.language !== null && langRow.language in TEXT ? (langRow.language as Lang) : 'de-CH';
    const words = TEXT[language];
    const currency = (list[0] as (typeof list)[number]).currency;
    const totalMinor = list.reduce((n, it) => n + it.amount_minor, 0);
    const dates = [...new Set(list.map((it) => it.execution_date ?? batch.execution_date))].sort();
    const lines = list.map((it) => {
      const skonto = it.skonto_minor ?? 0;
      return `${words.bill} ${it.vendor_reference ?? it.reference_value ?? it.vendor_bill_id} (${day(it.bill_date)}): ${formatAmount(it.amount_minor, it.currency)}${skonto > 0 ? `, ${words.skonto} ${formatAmount(skonto, it.currency)}` : ''}`;
    });
    const text = [
      `${words.greeting}`,
      '',
      words.intro(dates.map(day).join(', ')),
      '',
      ...lines,
      '',
      `${words.total}: ${formatAmount(totalMinor, currency)}`,
      '',
      words.closing,
      batch.debtor_name ?? '',
    ]
      .join('\n')
      .trimEnd();
    return {
      vendorId,
      creditorName: (list[0] as (typeof list)[number]).creditor_name,
      creditorIban: (list[0] as (typeof list)[number]).creditor_iban,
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
      })),
      text,
    };
  });
  return ok({ batchId: batch.id, status: batch.status, advices });
}
