/**
 * Two invented books for the VAT cases of 26.12.2026 (benchmark «MWST-Verwaltung»): Velowerk Sihl, Saldosteuersatz with
 * Reparatur 5,3 % on 3400 and Handel 2,1 % on 3200, and Atelier Lindenhof GmbH, effektiv. Synthetic by construction.
 */
import { world, must } from './paid-world.mjs';

export { must };

export const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
export const H2 = { periodStart: '2026-07-01', periodEnd: '2026-12-31' };
export const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
export const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };

export const ACTIVITIES = [
  { activityId: 'reparatur', name: 'Reparatur', activityCode: '00123', rateBp: 530, accounts: ['3400'] },
  { activityId: 'handel', name: 'Handel', activityCode: '00456', rateBp: 210, accounts: ['3200'] },
];

export function book(options = {}) {
  const w = world({ at: '2026-06-20T09:00:00.000Z', name: 'Atelier Lindenhof GmbH', ...options });
  let n = 0;
  w.try = (verb, input = {}, actor) => w.call(verb, { idempotencyKey: `vw-${(n += 1)}`, ...input }, actor);
  w.do = (verb, input = {}) => must(w.try(verb, input), verb);
  /** Lines as [account number, Rappen (+ debit, - credit), tax code?]. */
  w.post = (date, lines, more = {}) =>
    w.try('post_entry', { date, source: 'manual', description: 'Muster', lines: lines.map(([number, m, taxCode]) => ({ account: w.acc(number), ...(m > 0 ? { debit: m } : { credit: -m }), ...(taxCode ? { taxCode } : {}) })), ...more });
  w.ret = (p = H1) => w.try('vat_return', p);
  /** { Ziffer: [base, tax] } of the lines that carry a figure. */
  w.ziffern = (p) => Object.fromEntries(must(w.ret(p), 'vat_return').lines.filter((l) => l.baseMinor || l.taxMinor).map((l) => [l.code, [l.baseMinor, l.taxMinor]]));
  w.acts = (p) => must(w.ret(p), 'vat_return').saldoActivities.map((a) => [a.name, a.baseMinor]);
  w.payable = (p) => ((r) => r.payableMinor - r.creditMinor)(must(w.ret(p), 'vat_return'));
  /** The lines of the newest entries as «number amount code». */
  w.journal = (entryId) =>
    w.store.db
      .prepare('SELECT a.number, l.debit_minor d, l.credit_minor c, l.tax_code t FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
      .all(entryId)
      .map((r) => `${r.number} ${r.d || -r.c}${r.t ? ' ' + r.t : ''}`);
  w.sales = () => {
    w.do('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const items = {};
    w.item = (account, taxCode = 'UST81') => (items[account + taxCode] ??= w.do('create_item', { name: 'Artikel ' + account + taxCode, defaultUnitPriceMinor: 100000, defaultTaxCode: taxCode, revenueAccountId: w.acc(account) }).item.id);
    w.customer = w.do('create_contact', { partyRole: 'customer', name: 'Kundin Muster AG' }).contact.id;
    /** Lines as [revenue account of the item or null for a free line, net, tax code?, more?]. */
    w.draft = (lines, date = '2026-05-17', more = {}) =>
      w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: date, lines: lines.map(([account, net, taxCode = 'UST81', extra = {}]) => ({ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: net, taxCode, ...(account ? { itemId: w.item(account, taxCode) } : {}), ...extra })), ...more }).document.id;
    w.invoice = (lines, date, more) => {
      const id = w.draft(lines, date, more);
      w.do('issue_invoice', { invoiceId: id });
      return id;
    };
    w.payIn = (id, amountMinor, more = {}, date = '2026-05-25') =>
      w.try('record_payment', { direction: 'incoming', date, amountMinor, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor, ...more }] });
    return w;
  };
  return w;
}

/** Velowerk Sihl: Saldo, Reparatur 5,3 % on 3400 and Handel 2,1 % on 3200. `extra` maps further accounts: { handel: ['3800'] }. */
export function velowerk(options = {}, extra = {}) {
  const w = book({ method: 'saldo', name: 'Velowerk Sihl', ...options });
  w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: ACTIVITIES.map((a) => ({ ...a, accounts: [...a.accounts, ...(extra[a.activityId] ?? [])] })) });
  return w.sales();
}
