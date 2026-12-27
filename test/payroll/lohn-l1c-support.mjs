// Test support for Lohn slice L1c (US-Q02.9, the hand-off net-pay claim, D282 points 13 and 14, rulings R-L20 to
// R-L28).
//
// SYNTHETIC BY CONSTRUCTION: every person, IBAN, RF reference and amount is invented. The two people are invented
// (Petra Beispiel, Quirin Muster); their IBANs are the mod-97 IBANs of `payout-support.mjs` on the published clearing
// number 00762; the amounts are the spec's own invented figures (-80.00, 50.00, 3'000.00, ...).

import assert from 'node:assert/strict';

import { world, addEmployee, must, debitBalance, IBAN_A, IBAN_B, DEBTOR_IBAN } from './payout-support.mjs';
import { payrollPayoutProfileSet, payrollNetPay, listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';
import { listPayrollNetClaims, payrollClaimSettle } from '../../dist/core/payroll/netClaims.js';
import { wageJournalPost } from '../../dist/core/payroll/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { reverseEntry, postEntry } from '../../dist/core/ledger/index.js';
import { importCamt } from '../../dist/core/banking/index.js';
import { bookBankLine } from '../../dist/core/banking/bankBooking.js';

export { must, IBAN_A, IBAN_B };

let settingSeq = 0;
/** Set a setting as the book's person, each call under its own key (a value set twice is set twice). */
export function set(t, key, value) {
  settingSeq += 1;
  return must(settingsSet(t.ctx, { key, value, idempotencyKey: `l1c-set-${settingSeq}-${key}` }), `settings_set ${key}`);
}

/**
 * A hand-off book with P (Petra) and Q (Quirin), both with a salary IBAN, the advance account 1140 in the chart and
 * `payroll.negative_net = carry_forward` unless `carry: false`.
 */
export function book({ advances = false, carry = true, claimOnly } = {}) {
  const t = world({ advances });
  if (!advances) must(createAccount(t.ctx, { number: '1140', name: 'Vorschüsse und Darlehen', type: 'asset', idempotencyKey: 'acc-1140' }), 'create 1140');
  const P = addEmployee(t.ctx, { firstName: 'Petra', lastName: 'Beispiel', name: 'Petra Beispiel' }, 'lp').employeeId;
  const Q = addEmployee(t.ctx, { firstName: 'Quirin', lastName: 'Muster', name: 'Quirin Muster' }, 'lq').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: P, iban: IBAN_A, idempotencyKey: 'prof-p' }), 'profile P');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: Q, iban: IBAN_B, idempotencyKey: 'prof-q' }), 'profile Q');
  if (carry) set(t, 'payroll.negative_net', 'carry_forward');
  if (claimOnly !== undefined) set(t, 'payroll.claim_only_list', claimOnly);
  return { ...t, P, Q };
}

/** A confirmed net-pay call (a net-pay run or a claim-only run), as the answer. */
export function pay(t, runMonth, lines, idempotencyKey, extra = {}) {
  return payrollNetPay(t.ctx, { runMonth, bankAccountId: t.bankAccountId, lines, confirm: true, idempotencyKey, ...extra });
}

/** The posted debit balance of an account number (a credit balance reads negative). */
export const bal = (t, number) => debitBalance(t.store, t.workspaceId, number);

/** The 1140, 2260 and 5800 balances at once, in Rappen. */
export const balances = (t) => ({ a1140: bal(t, '1140'), a2260: bal(t, '2260'), a5800: bal(t, '5800') });

/** The one claim of a person and month, as `list_payroll_net_claims` reads it. */
export function claimOf(t, employeeId, month) {
  const list = must(listPayrollNetClaims(t.ctx, { employeeId, month }), 'list claims');
  assert.equal(list.claims.length, 1, `one claim head for ${employeeId} ${month}`);
  return list.claims[0];
}

/** A confirmed settlement. */
export function settle(t, input) {
  return payrollClaimSettle(t.ctx, { confirm: true, ...input });
}

/** Reverse an entry, answering the reversal's id. */
export function storno(t, entryId, key) {
  return must(reverseEntry(t.ctx, { entryId, idempotencyKey: key }), `reverse ${entryId}`).reversalId;
}

/** A repayment booked by hand (no bank line): 1020 debit, 1140 credit. */
export function handRepayment(t, amountMinor, date, key) {
  return must(
    postEntry(t.ctx, {
      date,
      description: 'Rückzahlung',
      source: 'manual',
      lines: [
        { account: t.acc('1020'), debit: amountMinor },
        { account: t.acc('1140'), credit: amountMinor },
      ],
      idempotencyKey: key,
    }),
    'hand repayment',
  ).entryId;
}

/** A payment to the person booked by hand (a refund): 1140 debit, 1020 credit. */
export function handRefund(t, amountMinor, date, key) {
  return must(
    postEntry(t.ctx, {
      date,
      description: 'Auszahlung Guthaben',
      source: 'manual',
      lines: [
        { account: t.acc('1140'), debit: amountMinor },
        { account: t.acc('1020'), credit: amountMinor },
      ],
      idempotencyKey: key,
    }),
    'hand refund',
  ).entryId;
}

const major = (minor) => (minor / 100).toFixed(2);

/** A camt.053 with incoming lines, each optionally carrying a structured SCOR (RF) reference and the payer. */
export function camtIn({ statementId, entries, iban = DEBTOR_IBAN }) {
  const net = entries.reduce((s, e) => s + e.amountMinor, 0);
  const ntry = entries
    .map((e) => {
      const strd = e.rf !== undefined ? `<Strd><CdtrRefInf><Tp><CdOrPrtry><Cd>SCOR</Cd></CdOrPrtry></Tp><Ref>${e.rf}</Ref></CdtrRefInf></Strd>` : '';
      const rmt = `<RmtInf>${e.ustrd !== undefined ? `<Ustrd>${e.ustrd}</Ustrd>` : ''}${strd}</RmtInf>`;
      const rltd = e.name !== undefined ? `<RltdPties><Dbtr><Pty><Nm>${e.name}</Nm></Pty></Dbtr><DbtrAcct><Id><IBAN>${e.iban}</IBAN></Id></DbtrAcct></RltdPties>` : '';
      return `<Ntry><NtryRef>${e.ref}</NtryRef><Amt Ccy="CHF">${major(e.amountMinor)}</Amt><CdtDbtInd>CRDT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><RvslInd>false</RvslInd><BookgDt><Dt>${e.date}</Dt></BookgDt><ValDt><Dt>${e.date}</Dt></ValDt>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>RCDT</Cd><SubFmlyCd>OTHR</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls><TxDtls>${rltd}${rmt}</TxDtls></NtryDtls></Ntry>`;
    })
    .join('\n');
  const dates = entries.map((e) => e.date).sort();
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${statementId}-msg</MsgId><CreDtTm>${dates[dates.length - 1]}T20:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${statementId}</Id><ElctrncSeqNb>1</ElctrncSeqNb>
<FrToDt><FrDtTm>${dates[0]}T00:00:00</FrDtTm><ToDtTm>${dates[dates.length - 1]}T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${iban}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">0.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${major(net)}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
${ntry}
</Stmt></BkToCstmrStmt></Document>`;
}

/** Import one incoming line and answer its bank line id (or undefined when the import deduped it). */
export function importLine(t, line, key) {
  const res = must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: camtIn({ statementId: `L1C-${key}`, entries: [line] }), idempotencyKey: `imp-${key}` }), `import ${key}`);
  const row = t.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND statement_id = ?').get(t.workspaceId, res.statementId);
  return { res, bankTxnId: row?.id };
}

/** The bank inbox books an incoming line to 1140 (1020 debit, 1140 credit): the entry `paid_in` names. */
export function inboxRepayment(t, { amountMinor, date, rf, key, name = 'Petra Beispiel', iban = IBAN_A }) {
  const { bankTxnId } = importLine(t, { ref: `R-${key}`, amountMinor, date, rf, name, iban, ustrd: 'Rückzahlung Lohn' }, key);
  const booked = must(bookBankLine(t.ctx, { bankTxnId, target: { kind: 'accounts', legs: [{ accountId: t.acc('1140'), amountMinor }] }, idempotencyKey: `book-${key}` }), 'book bank line');
  return { bankTxnId, entryId: booked.entryId };
}

/**
 * A provider's wage journal through the real door (`wage_journal_post`): gross on 5000 against the clearing account
 * and, when `credit1140` is given, the provider's deduction of a carried negative net credited to 1140. Answers the
 * posting and its 1140 line id.
 */
export function wageJournal(t, { date, grossMinor, credit1140 = 0, debit2260 = 0, key }) {
  const lines = [{ accountNumber: '5000', debitMinor: grossMinor, description: 'Bruttolohn' }];
  if (debit2260 > 0) lines.push({ accountNumber: '2260', debitMinor: debit2260, description: 'Negativer Nettolohn' });
  const clearingCredit = grossMinor + debit2260 - credit1140;
  // A negative net leaves 2260 in debit: the journal credits the social contributions (2270) instead.
  if (debit2260 > 0) lines.push({ accountNumber: '2270', creditMinor: clearingCredit, description: 'Sozialabzüge' });
  else lines.push({ accountNumber: '2260', creditMinor: clearingCredit, description: 'Nettolohn' });
  if (credit1140 > 0) lines.push({ accountNumber: '1140', creditMinor: credit1140, description: 'Verrechnung Forderung' });
  const posted = must(wageJournalPost(t.ctx, { lines, entryDate: date, confirm: true, idempotencyKey: key }), `wage journal ${key}`);
  const line =
    credit1140 > 0
      ? t.store.db.prepare('SELECT id FROM journal_line WHERE entry_id = ? AND account_id = ? AND credit_minor > 0').get(posted.postedEntryId, t.acc('1140')).id
      : null;
  return { wageJournalPostId: posted.wageJournalPostId, postedEntryId: posted.postedEntryId, lineId: line };
}

/**
 * THE 1140 INVARIANT (r7 LOW b, US-Q02.9): on a fixture where nothing else is booked on 1140, after every step, 1140 =
 * the sum over all claims of (open - owed - excess write-off) + the open advances. Asserted after every step of every
 * attack that books nothing else on 1140.
 */
export function assert1140(t, where) {
  const claims = must(listPayrollNetClaims(t.ctx, {}), 'list claims').claims;
  const claimsPart = claims.reduce((n, c) => n + c.openMinor - c.owedMinor - c.excessWriteoffMinor, 0);
  const advances = must(listPayrollNetPayRuns(t.ctx, {}), 'list runs').advances.reduce((n, a) => n + a.openMinor, 0);
  assert.equal(bal(t, '1140'), claimsPart + advances, `1140 invariant (${where}): 1140 = sum(open - owed - excess) + open advances`);
}

/** Row counts of the four claim tables and the ledger, so idempotency is asserted on ROWS. */
export function claimRows(t, workspaceId = t.workspaceId) {
  const one = (sql) => t.store.db.prepare(sql).get(workspaceId).n;
  return {
    heads: one('SELECT COUNT(*) AS n FROM payroll_net_claims WHERE workspace_id = ?'),
    claimRuns: one('SELECT COUNT(*) AS n FROM payroll_net_claim_runs WHERE workspace_id = ?'),
    lines: one('SELECT COUNT(*) AS n FROM payroll_net_claim_lines WHERE workspace_id = ?'),
    moves: one('SELECT COUNT(*) AS n FROM payroll_net_claim_moves WHERE workspace_id = ?'),
    runs: one('SELECT COUNT(*) AS n FROM payroll_net_pay_runs WHERE workspace_id = ?'),
    requests: one('SELECT COUNT(*) AS n FROM payroll_net_pay_requests WHERE workspace_id = ?'),
    releases: one('SELECT COUNT(*) AS n FROM payroll_net_pay_releases WHERE workspace_id = ?'),
    entries: one('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?'),
    bankTxns: one('SELECT COUNT(*) AS n FROM bank_txn WHERE workspace_id = ?'),
  };
}
