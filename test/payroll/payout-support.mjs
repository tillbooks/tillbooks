// Test support for Q02 (Nettolöhne auszahlen).
//
// SYNTHETIC BY CONSTRUCTION: every person, IBAN and amount is invented. The IBANs are computed here with
// the ISO 13616 mod-97 rule from invented account numbers on the published UBS clearing number 00762 (a
// plain IBAN, outside the QR-IID range 30000 to 31999), so they are valid in form and belong to nobody.

import { setup as payrollSetup, addEmployee, capCtx, secondWorkspace } from './support.mjs';
import { createBankAccount } from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

export { addEmployee, capCtx, secondWorkspace };

/** A valid CH IBAN for an invented 12-digit account on the given 5-digit clearing number (mod-97). */
export function makeIban(iid, account) {
  const bban = `${iid}${account}`;
  const numeric = `${bban}CH00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const d of numeric) rem = (rem * 10 + Number(d)) % 97;
  return `CH${String(98 - rem).padStart(2, '0')}${bban}`;
}

export const IBAN_A = makeIban('00762', '000000100001');
export const IBAN_A2 = makeIban('00762', '000000100002');
export const IBAN_B = makeIban('00762', '000000200001');
export const IBAN_AMT = makeIban('00762', '000000900009');
/** A constructed QR-IBAN (IID 30000), refused as a salary account. */
export const QR_IBAN = makeIban('30000', '000000300003');
/** The debtor account the runs pay from. */
export const DEBTOR_IBAN = makeIban('00762', '000000555555');

export function must(res, what) {
  if (!res.ok) throw new Error(`${what} failed: ${res.error} ${JSON.stringify(res)}`);
  return res;
}

export function setSetting(ctx, key, value) {
  return must(settingsSet(ctx, { key, value, idempotencyKey: `set-${key}-${String(value)}` }), `settings_set ${key}`);
}

/** The payroll world plus a CHF debit account and, when asked, the net-pay switches on. */
export function world(opts = {}) {
  const t = payrollSetup();
  const bank = must(
    createBankAccount(t.ctx, { name: 'Lohnkonto', iban: DEBTOR_IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: 'bank-q02' }),
    'create_bank_account',
  );
  if (opts.payNet !== false) setSetting(t.ctx, 'payroll.pay_net', 'on');
  if (opts.advances === true) {
    must(createAccount(t.ctx, { number: '1140', name: 'Vorschüsse und Darlehen', type: 'asset', idempotencyKey: 'acc-1140' }), 'create_account 1140');
    setSetting(t.ctx, 'payroll.advances', 'on');
  }
  return { ...t, bankAccountId: bank.bankAccountId };
}

/** Row counts across every table a Q02 write can touch, so idempotency is asserted on ROWS. */
export function counts(store, workspaceId) {
  const one = (sql) => store.db.prepare(sql).get(workspaceId).n;
  return {
    profiles: one('SELECT COUNT(*) AS n FROM payroll_payout_profiles WHERE workspace_id = ?'),
    runs: one('SELECT COUNT(*) AS n FROM payroll_net_pay_runs WHERE workspace_id = ?'),
    items: one('SELECT COUNT(*) AS n FROM payroll_net_pay_items WHERE workspace_id = ?'),
    advances: one('SELECT COUNT(*) AS n FROM payroll_advances WHERE workspace_id = ?'),
    offsets: one('SELECT COUNT(*) AS n FROM payroll_advance_offsets WHERE workspace_id = ?'),
    slips: one('SELECT COUNT(*) AS n FROM payroll_slips WHERE workspace_id = ?'),
    entries: one('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?'),
    files: one('SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ?'),
  };
}

/** The posted net (debits minus credits) on an account number. */
export function debitBalance(store, workspaceId, number) {
  return store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE a.workspace_id = ? AND a.number = ? AND e.status = 'posted'`,
    )
    .get(workspaceId, number).net;
}

/** Decode the pain.001 a run answered. */
export function xmlOf(res) {
  return Buffer.from(res.xmlBase64, 'base64').toString('utf8');
}
