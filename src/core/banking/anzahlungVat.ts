/**
 * D178 E3, the owner's decision of 21.10.2026: VAT on a RECEIVED customer Anzahlung (MWSTG Art. 40: under
 * agreed consideration the tax on an advance payment arises when it is collected), behind the setting
 * `bank.anzahlung_vat` (default OFF: the VAT arises with the invoice, as before).
 *
 * WHEN ON. A `contact` booking of money IN from a CUSTOMER books the Umsatzsteuer on receipt with the code
 * of `bank.anzahlung_vat_code` (default `UST81`, the normal rate), priced on the base-currency gross on the
 * line's date, as a pair on 1300 Aktive Rechnungsabgrenzung: debit 1300 gross, credit 1300 net (the base
 * line carrying the trace, A06's convention) and credit 2200 the tax. The customer's balance is untouched
 * (the Guthaben stays gross on 1100, A16's OP-Liste and its reconciliation to 1100 unchanged); 1300 holds
 * the tax paid ahead until the invoice carries it.
 *
 * CLEARED ON APPLICATION. The invoice books its own full Umsatzsteuer. So when A14's `allocate_payment`
 * applies the Guthaben to an invoice, the share of the receipt VAT that the applied cash carries is
 * reversed (`clearAnzahlungVatOnAllocation`, the mirrored pair: debit 2200, credit 1300, the trace
 * negated), dated the day of the application, at the RECEIPT's rate and code. Across a quarter boundary:
 * the receipt quarter declares the Anzahlung's base and tax, the invoice quarter declares the invoice and
 * the clearing, which net to zero. Each clearing is on record (`bank_anzahlung_vat_clearing`), and
 * `reopen_bank_line` reverses the clearings and the receipt VAT with the payment.
 *
 * With the Anzahlungen account (mode `anzahlung`) there is no application step in TILL (the
 * reclassification to 1100 is a manual entry), so the receipt VAT is booked the same way and the answer
 * warns `anzahlung_vat_clears_on_reclassification`: that manual entry must reverse it.
 *
 * A leaf module: it imports neither the payments nor the banking barrels, so A14's `allocatePayment` can
 * call it without a cycle (the `reimbursementReversal.ts` precedent).
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { settlesNowSql } from '../payments/releasedAllocation.js';
import { carryTaxCode, postEntry } from '../ledger/postEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import { buildVatLines, mirrorVatLine } from '../vat/applyVat.js';
import { outsideVatDuty } from '../vat/saldoGenerations.js';
import { getSetting } from '../settings/settings.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { bookToday } from '../time/day.js';

/** The account the tax paid ahead on a received Anzahlung waits on until the invoice carries it. */
export const ANZAHLUNG_VAT_ACCOUNT = '1300';

/** The receipt VAT of one booking: the code, the account and the lines (debit 1300 gross, credit net and tax). */
export interface AnzahlungVatPlan {
  taxCode: string;
  accountId: string;
  grossMinor: number;
  lines: LineInput[];
}

/** The pair on the VAT account for `grossMinor` in the base currency, priced at `supplyDate`. */
function vatPair(ctx: WorkspaceContext, accountId: string, grossMinor: number, taxCode: string, supplyDate: string): LineInput[] | Err {
  try {
    const lines = buildVatLines(ctx, {
      counterAccount: accountId,
      revenueOrExpenseAccount: accountId,
      amountMinor: grossMinor,
      amountIsGross: true,
      taxCode,
      direction: 'output',
      supplyDate,
    }) as LineInput[];
    return lines.map((l) => (l.taxCode !== undefined ? { ...l, supplyDate } : l));
  } catch (e) {
    return err('vat_lines_refused', { field: 'bank.anzahlung_vat_code', taxCode, reason: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * The receipt VAT a `contact` booking owes, or null when the setting is off or the booking is not money in
 * from a customer. Refuses `invalid_anzahlung_vat_code` (the configured code is missing, archived or not an
 * output code) and `needs_account` (no 1300 in the chart).
 */
export function planAnzahlungVat(
  ctx: WorkspaceContext,
  input: { counterpartyKind: 'customer' | 'supplier'; moneyIn: boolean; grossBaseMinor: number; date: string },
): { vat: AnzahlungVatPlan | null } | { error: Err } {
  if (getSetting<boolean>(ctx, 'bank.anzahlung_vat') !== true) return { vat: null };
  if (input.counterpartyKind !== 'customer' || !input.moneyIn) return { vat: null };
  // Outside the VAT duty a prepayment owes none.
  if (outsideVatDuty(ctx, input.date)) return { vat: null };
  const taxCode = getSetting<string>(ctx, 'bank.anzahlung_vat_code').trim();
  const code = ctx.store.db
    .prepare('SELECT kind, active FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, taxCode) as { kind: string; active: number } | undefined;
  if (code === undefined || code.active !== 1 || code.kind !== 'output') {
    return {
      error: err('invalid_anzahlung_vat_code', {
        settingKey: 'bank.anzahlung_vat_code',
        taxCode,
        reason: code === undefined ? 'missing' : code.active !== 1 ? 'archived' : 'not_an_output_code',
        sentence: {
          en: 'The VAT code for prepayments is not an active output code. Name one in the settings, or turn VAT on prepayments off.',
          'de-CH': 'Der MWST-Code für Anzahlungen ist kein aktiver Umsatzsteuer-Code. Wähle einen in den Einstellungen oder schalte die MWST auf Anzahlungen aus.',
        },
      }),
    };
  }
  const account = ctx.store.db
    .prepare('SELECT id, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, ANZAHLUNG_VAT_ACCOUNT) as { id: string; archived: number } | undefined;
  if (account === undefined || account.archived === 1) {
    return { error: err('needs_account', { role: 'anzahlung_vat', number: ANZAHLUNG_VAT_ACCOUNT, reason: account === undefined ? 'missing' : 'archived' }) };
  }
  const lines = vatPair(ctx, account.id, input.grossBaseMinor, taxCode, input.date);
  if (!Array.isArray(lines)) return { error: lines };
  return { vat: { taxCode, accountId: account.id, grossMinor: input.grossBaseMinor, lines } };
}

/** The receipt VAT entry a payment's live contact decision names, with its code, date and gross, or null. */
function receiptVatOf(ctx: WorkspaceContext, paymentId: string): { entryId: string; taxCode: string; supplyDate: string; accountId: string; grossMinor: number } | null {
  const row = ctx.store.db
    .prepare(
      `SELECT d.entry_id AS entryId, e.date AS date FROM bank_line_decision d
         JOIN journal_entry e ON e.id = d.entry_id AND e.workspace_id = d.workspace_id
        WHERE d.workspace_id = ? AND d.payment_id = ? AND d.target_kind = 'contact' AND d.superseded_at IS NULL
          AND e.source = 'camt' AND e.status = 'posted'`,
    )
    .get(ctx.workspaceId, paymentId) as { entryId: string; date: string } | undefined;
  // US-A14.11: a prepayment recorded in the Werkbank carries its receipt VAT in the payment's OWN entry
  // (no bank-line decision names one), so that entry is read the same way when no decision answers.
  const own =
    row !== undefined
      ? undefined
      : (ctx.store.db
          .prepare(
            `SELECT e.id AS entryId, e.date AS date FROM payment p
               JOIN journal_entry e ON e.id = p.journal_entry_id AND e.workspace_id = p.workspace_id
              WHERE p.workspace_id = ? AND p.id = ? AND p.status = 'posted' AND e.status = 'posted' AND e.source = 'payment'`,
          )
          .get(ctx.workspaceId, paymentId) as { entryId: string; date: string } | undefined);
  const found = row ?? own;
  if (found === undefined) return null;
  return receiptVatIn(ctx, found);
}

/** The receipt VAT pair inside one entry (the 1300 line with a tax code), or null when it carries none. */
function receiptVatIn(ctx: WorkspaceContext, row: { entryId: string; date: string }): { entryId: string; taxCode: string; supplyDate: string; accountId: string; grossMinor: number } | null {
  const base = ctx.store.db
    .prepare(
      `SELECT l.account_id AS accountId, l.tax_code AS taxCode, l.supply_date AS supplyDate FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.workspace_id = ? AND a.number = ? AND l.tax_code IS NOT NULL LIMIT 1`,
    )
    .get(row.entryId, ctx.workspaceId, ANZAHLUNG_VAT_ACCOUNT) as { accountId: string; taxCode: string; supplyDate: string | null } | undefined;
  if (base === undefined) return null;
  const gross = ctx.store.db
    .prepare('SELECT COALESCE(SUM(debit_minor), 0) AS g FROM journal_line WHERE entry_id = ? AND account_id = ?')
    .get(row.entryId, base.accountId) as { g: number };
  return { entryId: row.entryId, taxCode: base.taxCode, supplyDate: base.supplyDate ?? row.date, accountId: base.accountId, grossMinor: gross.g };
}

/**
 * SQL: the clearing `c` still stands (security review: a clearing whose entry has a posted reversal no
 * longer clears anything, so it counts neither as cleared cash nor as an earlier clearing to re-book).
 */
const LIVE_CLEARING = (c: string): string =>
  `NOT EXISTS (SELECT 1 FROM journal_entry rv WHERE rv.workspace_id = ${c}.workspace_id AND rv.reverses_entry_id = ${c}.entry_id AND rv.status = 'posted')`;

/** The cash a payment's receipt VAT has already been cleared for (applications and refunds), from the record. */
function clearedCashOf(ctx: WorkspaceContext, paymentId: string): number {
  return (
    ctx.store.db
      .prepare(`SELECT COALESCE(SUM(c.applied_minor), 0) AS n FROM bank_anzahlung_vat_clearing c
                 WHERE c.workspace_id = ? AND c.payment_id = ? AND ${LIVE_CLEARING('c')}`)
      .get(ctx.workspaceId, paymentId) as { n: number }
  ).n;
}

/** The VAT lines of a posted entry on the VAT-on-Anzahlung account and 2200, as plain lines to post again. */
function vatLinesOf(ctx: WorkspaceContext, entryId: string, accountId: string): LineInput[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id AS account, l.debit_minor AS debit, l.credit_minor AS credit, l.tax_code AS taxCode, l.supply_date AS supplyDate,
              l.tax_amount_minor AS taxAmount
         FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.workspace_id = ? AND (l.account_id = ? OR a.number = '2200') ORDER BY l.rowid`,
    )
    .all(entryId, ctx.workspaceId, accountId) as { account: string; debit: number; credit: number; taxCode: string | null; supplyDate: string | null; taxAmount: number | null }[];
  return rows.map((r) => ({
    account: r.account,
    ...(r.debit > 0 ? { debit: r.debit } : {}),
    ...(r.credit > 0 ? { credit: r.credit } : {}),
    ...(r.taxCode !== null ? { taxCode: r.taxCode } : {}),
    ...(r.taxCode !== null && r.supplyDate !== null ? { supplyDate: r.supplyDate } : {}),
    // Integration critic r2: the stamped tax rides along as A02's gross-entered HINT, so a gross-split pair
    // (tax = round(gross x rate / (1 + rate)), one Rappen off the net-forward figure) posts again exactly.
    ...(r.taxCode !== null && r.taxAmount !== null ? { taxAmount: Math.abs(r.taxAmount) } : {}),
  }));
}

export type AnzahlungVatClearingKind = 'application' | 'refund';

/**
 * Clear the share of a Guthaben's receipt VAT that `cashMinor` more of it carries: applied to an invoice
 * (`application`, from A14's `allocate_payment`) or handed back to the customer (`refund`, an
 * Entgeltsminderung, from a refund booked on a bank line). Inside the caller's transaction; answers a
 * refusal (the caller aborts and nothing commits), or the clearing entry's id, or null when the payment
 * carries no receipt VAT.
 *
 * EXACT TO THE RAPPEN (critic E3-R2-3). The share is taken on the CUMULATIVE cash (what earlier clearings
 * covered is on record, `applied_minor`). An intermediate clearing is the canonical pair for its gross
 * share, so every tagged line passes A02's gate. The clearing that covers the LAST of the Guthaben does not
 * re-derive a tax: it posts the exact mirror of the receipt pair and re-books every earlier clearing pair in
 * the receipt's direction, so it nets to exactly what is left (each line still canonical) and the clearings
 * add up to the receipt's base and tax.
 */
export function clearAnzahlungVat(
  ctx: WorkspaceContext,
  payment: { id: string; amountMinor: number },
  cashMinor: number,
  opts: { kind: AnzahlungVatClearingKind; date?: string; linkId?: string | null },
): { entryId: string | null } | { error: Err } {
  if (cashMinor <= 0 || payment.amountMinor <= 0) return { entryId: null };
  const receipt = receiptVatOf(ctx, payment.id);
  if (receipt === null) return { entryId: null };
  const before = Math.min(clearedCashOf(ctx, payment.id), payment.amountMinor);
  const after = Math.min(before + cashMinor, payment.amountMinor);
  if (after <= before) return { entryId: null };
  const share = (cash: number) => Math.round((receipt.grossMinor * cash) / payment.amountMinor);
  const grossMinor = share(after) - share(before);
  // Integration critic r2 (23.11.2026): NO NETTING. Every entry this clearing posts is one canonical pair, so
  // each passes A02's trace gate on its own and every split reconciles by construction. An intermediate
  // clearing posts the canonical pair for its gross share. The clearing that covers the LAST of the Guthaben
  // posts the exact mirror of the receipt pair as one entry, and re-books each earlier clearing pair (in the
  // receipt's direction) as an entry of its own: together they leave exactly what is left, and the clearings
  // add up to the receipt's base and tax. (The old single netted entry re-derived one tax over the summed
  // base and missed by a Rappen on uneven splits: `vat_trace_unreconciled`.)
  const parts: { lines: LineInput[]; grossMinor: number; appliedMinor: number }[] = [];
  if (after === payment.amountMinor) {
    const earlier = ctx.store.db
      .prepare(
        `SELECT c.entry_id AS e, c.gross_minor AS g FROM bank_anzahlung_vat_clearing c
          WHERE c.workspace_id = ? AND c.payment_id = ? AND ${LIVE_CLEARING('c')} ORDER BY c.rowid`,
      )
      .all(ctx.workspaceId, payment.id) as { e: string; g: number }[];
    parts.push({ lines: vatLinesOf(ctx, receipt.entryId, receipt.accountId).map((l) => mirrorVatLine(l)), grossMinor: receipt.grossMinor, appliedMinor: after - before });
    for (const e of earlier) {
      // A re-book covers no new cash (`applied_minor` 0): it only undoes the earlier pair inside this clearing.
      parts.push({ lines: vatLinesOf(ctx, e.e, receipt.accountId).map((l) => carryTaxCode(mirrorVatLine(l))), grossMinor: -e.g, appliedMinor: 0 });
    }
  } else {
    if (grossMinor <= 0) return { entryId: null };
    const pair = vatPair(ctx, receipt.accountId, grossMinor, receipt.taxCode, receipt.supplyDate);
    if (!Array.isArray(pair)) return { error: pair };
    parts.push({ lines: pair.map((l) => mirrorVatLine(l)), grossMinor, appliedMinor: after - before });
  }
  const description =
    opts.kind === 'refund'
      ? 'Anzahlung zurückbezahlt: MWST auf Anzahlung korrigiert (Entgeltsminderung)'
      : 'Anzahlung angerechnet: MWST auf Anzahlung zurückgebucht';
  const insert = ctx.store.db.prepare(
    `INSERT INTO bank_anzahlung_vat_clearing
       (entry_id, workspace_id, payment_id, receipt_entry_id, gross_minor, applied_minor, kind, link_id, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let firstEntryId: string | null = null;
  for (const part of parts) {
    if (part.lines.length === 0) continue;
    const posted = postEntry(ctx, {
      date: opts.date ?? bookToday(ctx),
      source: 'camt',
      description,
      // MINTED: the clearing is identified by its record row, never by a key a caller could derive.
      idempotencyKey: `anzahlung-vat-clear-${payment.id}-${ctx.ids.next('avc')}`,
      lines: part.lines,
    });
    if (!posted.ok) return { error: posted };
    insert.run(posted.entryId, ctx.workspaceId, payment.id, receipt.entryId, part.grossMinor, part.appliedMinor, opts.kind, opts.linkId ?? null, ctx.actor, ctx.clock.now());
    firstEntryId ??= posted.entryId as string;
  }
  return { entryId: firstEntryId };
}

/** The cash of a payment that refunds handed back with its receipt VAT kept: gone, and nothing was cleared for it. */
function keptVatCashOf(ctx: WorkspaceContext, paymentId: string): number {
  return (
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(n.vat_kept_minor,
                  CASE WHEN EXISTS (SELECT 1 FROM bank_anzahlung_vat_clearing c
                                      JOIN bank_line_decision d ON d.workspace_id = c.workspace_id AND d.link_id = c.link_id
                                     WHERE c.workspace_id = n.workspace_id AND c.payment_id = n.guthaben_payment_id
                                       AND c.kind = 'refund' AND d.payment_id = n.refund_payment_id)
                       THEN 0 ELSE n.amount_minor END)), 0) AS kept
           FROM payment_refund_netting n
           JOIN payment r ON r.workspace_id = n.workspace_id AND r.id = n.refund_payment_id AND r.status = 'posted'
          WHERE n.workspace_id = ? AND n.guthaben_payment_id = ?`,
      )
      .get(ctx.workspaceId, paymentId) as { kept: number }
  ).kept;
}

/**
 * US-A14.26: the cash of a payment that is with us again although its receipt VAT is cleared, because the invoice it was used
 * on is cancelled since. `usedMinor` is what of the payment is used now. Whatever uses the money next (an application or a
 * refund) takes this part first and clears nothing for it, so the share of the money that stays keeps its receipt VAT.
 */
export function clearedButFreeOf(ctx: WorkspaceContext, paymentId: string, usedMinor: number): number {
  return Math.max(0, clearedCashOf(ctx, paymentId) - (usedMinor - keptVatCashOf(ctx, paymentId)));
}

/**
 * A14's hook: the receipt VAT share of `cashMinor` newly applied to invoices, `usedBeforeMinor` being what of the payment
 * was used until then. Null, or a refusal.
 */
export function clearAnzahlungVatOnAllocation(ctx: WorkspaceContext, payment: { id: string; amountMinor: number }, cashMinor: number, usedBeforeMinor: number): Err | null {
  const done = clearAnzahlungVat(ctx, payment, cashMinor - clearedButFreeOf(ctx, payment.id, usedBeforeMinor), { kind: 'application' });
  return 'error' in done ? done.error : null;
}

/**
 * Owner, 21.10.2026: a customer's Guthaben that carry receipt VAT and cash not yet cleared (applied or
 * refunded), oldest first: what a refund to that customer hands back first. Pure read.
 *
 * Over the merge IDENTITY (US-C00.8, K1 critic finding 2): `bank_line_decision.contact_id` is frozen by
 * `bank_line_decision_contact_frozen`, so a duplicate's Guthaben keeps naming the tombstone. The id is
 * resolved to its survivor, and every row of that survivor's identity counts.
 */
export function refundableVatGuthabenOf(ctx: WorkspaceContext, contactId: string): { paymentId: string; amountMinor: number; openMinor: number }[] {
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId);
  const marks = identity.map(() => '?').join(', ');
  const viaLine = ctx.store.db
    .prepare(
      `SELECT p.id AS paymentId, p.amount_minor AS amountMinor, d.created_at AS at FROM bank_line_decision d
         JOIN payment p ON p.workspace_id = d.workspace_id AND p.id = d.payment_id
        WHERE d.workspace_id = ? AND d.contact_id IN (${marks}) AND d.target_kind = 'contact'
          AND d.superseded_at IS NULL AND p.status = 'posted' AND p.direction = 'incoming'
        ORDER BY d.created_at, d.rowid`,
    )
    .all(ctx.workspaceId, ...identity) as { paymentId: string; amountMinor: number; at: string }[];
  // US-A14.11 x E3 (integration critic major, 23.11.2026): a Werkbank Anzahlung carries its receipt VAT in the
  // payment's OWN entry and has no bank-line decision, so it is read from the payment itself (over the same
  // identity, `payment.counterparty_id` is frozen too). `receiptVatOf` below keeps only the ones whose own
  // entry holds a receipt VAT pair; a payment a live decision already names is not counted twice.
  const viaWerkbank = ctx.store.db
    .prepare(
      `SELECT p.id AS paymentId, p.amount_minor AS amountMinor, p.created_at AS at FROM payment p
         JOIN journal_entry e ON e.id = p.journal_entry_id AND e.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND p.counterparty_id IN (${marks}) AND p.counterparty_kind = 'customer'
          AND p.status = 'posted' AND p.direction = 'incoming' AND e.status = 'posted' AND e.source = 'payment'
          AND NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.workspace_id = p.workspace_id AND d.payment_id = p.id AND d.superseded_at IS NULL)
        ORDER BY p.created_at, p.rowid`,
    )
    .all(ctx.workspaceId, ...identity) as { paymentId: string; amountMinor: number; at: string }[];
  const rows = [...viaLine, ...viaWerkbank]
    .map((r, i) => ({ ...r, i }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.i - b.i))
    .map(({ paymentId, amountMinor }) => ({ paymentId, amountMinor }));
  return rows
    .filter((r) => receiptVatOf(ctx, r.paymentId) !== null)
    .map((r) => {
      // Security review: a refund can only hand back cash the Guthaben still holds. Capped by A14's own
      // unallocated rest of THIS payment (what was applied to invoices is gone) and by what earlier
      // clearings (applications, refunds) have not already covered.
      const allocated = (
        ctx.store.db
          .prepare(`SELECT COALESCE(SUM(a.payment_amount_minor), 0) AS n FROM payment_allocation a WHERE a.workspace_id = ? AND a.payment_id = ? AND ${settlesNowSql('a')}`)
          .get(ctx.workspaceId, r.paymentId) as { n: number }
      ).n;
      // What earlier refunds already handed back from this Guthaben is spent too (a live refund clearing
      // records the cash it netted against this payment), so a second refund cannot hand it back again.
      const refunded = (
        ctx.store.db
          .prepare(`SELECT COALESCE(SUM(c.applied_minor), 0) AS n FROM bank_anzahlung_vat_clearing c
                     WHERE c.workspace_id = ? AND c.payment_id = ? AND c.kind = 'refund' AND ${LIVE_CLEARING('c')}`)
          .get(ctx.workspaceId, r.paymentId) as { n: number }
      ).n;
      const unallocated = Math.max(0, r.amountMinor - allocated - refunded);
      const uncleared = r.amountMinor - Math.min(clearedCashOf(ctx, r.paymentId), r.amountMinor);
      return { ...r, openMinor: Math.min(unallocated, uncleared) };
    })
    .filter((r) => r.openMinor > 0);
}

/**
 * US-A14.11: the live clearings of a payment whose receipt VAT sits in its OWN entry (a Werkbank Anzahlung),
 * for `reverse_payment` to reverse with it. Empty for a bank line's Guthaben (its receipt VAT is the decision's
 * entry, which `reopen_bank_line` reverses together with its clearings).
 */
export function liveAnzahlungVatClearingsOfOwnEntry(ctx: WorkspaceContext, paymentId: string, paymentEntryId: string): string[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT c.entry_id AS e FROM bank_anzahlung_vat_clearing c
          WHERE c.workspace_id = ? AND c.payment_id = ? AND c.receipt_entry_id = ? AND ${LIVE_CLEARING('c')}
          ORDER BY c.rowid`,
      )
      .all(ctx.workspaceId, paymentId, paymentEntryId) as { e: string }[]
  ).map((r) => r.e);
}

/** The clearing entries recorded against a payment, oldest first (for `reopen_bank_line` to reverse). */
export function anzahlungVatClearingsOf(ctx: WorkspaceContext, paymentId: string): string[] {
  return (
    ctx.store.db
      .prepare('SELECT entry_id AS e FROM bank_anzahlung_vat_clearing WHERE workspace_id = ? AND payment_id = ? ORDER BY rowid')
      .all(ctx.workspaceId, paymentId) as { e: string }[]
  ).map((r) => r.e);
}

/** The refund corrections a refund line's decision posted (for its own `reopen_bank_line`). */
export function anzahlungVatCorrectionsOfLink(ctx: WorkspaceContext, linkId: string): string[] {
  return (
    ctx.store.db
      .prepare("SELECT entry_id AS e FROM bank_anzahlung_vat_clearing WHERE workspace_id = ? AND link_id = ? AND kind = 'refund' ORDER BY rowid")
      .all(ctx.workspaceId, linkId) as { e: string }[]
  ).map((r) => r.e);
}
