// @ts-nocheck
// D296 code critic, 19.12.2026 (non-author, FAIL): the findings, each with the test that bites.
//
// F1 + F2 (one class): under `payroll.gl_detail = summary` a text that must stay audited leaves the entry text and is
// MOVED to an append-only payroll table, never dropped: a wage journal reversal's reason
// (`wage_journal_reversal_detail`) and a settlement's own description (`payroll_settlement_detail`). Both are read
// back through the payroll read verbs under the payroll field map: a caller without `hr.payroll` reads `withheld`.
// The sweep's one further case: the line texts `payroll.line_text = entry_description` asks for are moved with the
// rest of the caller's text to `wage_journal_post_detail`.
// F3: the setting text says what the code does (a batch TILL created comes back as one line; a batch from the payroll
// program's own payment file still lands per person).
// F4: §H-TENANT on the bank claim: two books, the same end-to-end id and PmtInfId.
// F6: the merged bank line's identity (`entry_key`) is pinned.
//
// SYNTHETIC BY CONSTRUCTION: every book, person, IBAN, reason and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { capabilityFor } from '../../dist/core/access/index.js';
import { fixture } from '../api/conformance-contract.mjs';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { IBAN_A, IBAN_B } from './payout-support.mjs';
import { CANARY, CANARY_TOKENS, importPayrollReturns, ledgerAndBankRows } from './d296-support.mjs';

const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const REASON = `${CANARY.text} ${CANARY.first} ${CANARY.last} ${CANARY.ahv}`;
const LINES = [
  { accountNumber: '5000', debitMinor: 510000, description: `Bruttolohn ${CANARY.first} ${CANARY.last}` },
  { accountNumber: '2260', creditMinor: 510000, description: `Nettolohn ${CANARY.first} ${CANARY.last}` },
];

/** A provisioned book: `studio` the owner (holds `hr.payroll`), `agent` a bookkeeper (`post`, `hr.read`, `read_books`). */
function provisioned(glDetail = 'summary') {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Moved GmbH', 'mv-w');
  must(getAction('invite_member').run(deps, { workspaceId, email: 'b@muster.example', role: 'bookkeeper', idempotencyKey: 'mv-i' }), 'invite');
  const seat = getAction('list_members').run(deps, { workspaceId }).members.find((m) => m.actorId === 'agent');
  must(getAction('set_role').run(deps, { workspaceId, memberId: seat.memberId, role: 'bookkeeper' }), 'set_role');
  assert.equal(capabilityFor(deps.store, workspaceId, 'agent', 'hr.payroll'), false, 'the bookkeeper lacks hr.payroll');
  must(getAction('settings_set').run(deps, { workspaceId, key: 'payroll.gl_detail', value: glDetail, idempotencyKey: 'mv-gl' }), 'gl_detail');
  const as = (actor) => (name, input) => getAction(name).run({ ...deps, actor }, { workspaceId, ...input });
  return { deps, workspaceId, owner: as('studio'), bookkeeper: as('agent') };
}

const rows = (w, sql) => w.deps.store.db.prepare(sql).all(w.workspaceId);
const leaks = (w) => {
  const text = JSON.stringify(ledgerAndBankRows({ deps: w.deps, workspaceId: w.workspaceId }));
  return CANARY_TOKENS.filter((t) => text.includes(t));
};

test('F1: under summary a reversal reason is MOVED to wage_journal_reversal_detail, nowhere in the ledger or bank tables', () => {
  const w = provisioned();
  const post = must(w.owner('wage_journal_post', { entryDate: '2026-07-25', lines: LINES, confirm: true, idempotencyKey: 'mv-p' }), 'post');
  const rev = must(w.owner('wage_journal_reverse', { wageJournalPostId: post.wageJournalPostId, reason: REASON, idempotencyKey: 'mv-r' }), 'reverse');
  const detail = rows(w, 'SELECT * FROM wage_journal_reversal_detail WHERE workspace_id = ?');
  assert.equal(detail.length, 1, 'one row for the one mirror');
  assert.equal(detail[0].reason, REASON);
  assert.equal(detail[0].reversal_entry_id, rev.reversalEntryId);
  assert.equal(detail[0].wage_journal_post_id, post.wageJournalPostId);
  assert.equal(detail[0].actor, 'studio');
  assert.ok(detail[0].created_at.length > 0);
  assert.deepEqual(leaks(w), [], 'the canary reason reaches no ledger or bank row');
  // Append-only (§H-AUDIT).
  assert.throws(() => w.deps.store.db.prepare("UPDATE wage_journal_reversal_detail SET reason = 'x'").run(), /immutable/);
  assert.throws(() => w.deps.store.db.prepare('DELETE FROM wage_journal_reversal_detail').run(), /immutable/);
});

test('F1: the moved reason reads back through list_payroll_handoffs; a caller without hr.payroll reads it withheld', () => {
  const w = provisioned();
  const post = must(w.owner('wage_journal_post', { entryDate: '2026-07-25', lines: LINES, confirm: true, idempotencyKey: 'mv-p' }), 'post');
  must(w.owner('wage_journal_reverse', { wageJournalPostId: post.wageJournalPostId, reason: REASON, idempotencyKey: 'mv-r' }), 'reverse');
  const mine = must(w.owner('list_payroll_handoffs', {}), 'owner list').handoffs.find((h) => h.id === post.wageJournalPostId);
  assert.equal(mine.reversalReason, REASON);
  const theirs = must(w.bookkeeper('list_payroll_handoffs', {}), 'bookkeeper list');
  assert.equal(theirs.handoffs.find((h) => h.id === post.wageJournalPostId).reversalReason, null);
  assert.deepEqual(theirs.withheld, { fields: ['handoffs[].reversalReason'], capability: 'hr.payroll' });
});

test('F1: under per_person the reason rides the mirror text as today, and no detail row is written', () => {
  const w = provisioned('per_person');
  const post = must(w.owner('wage_journal_post', { entryDate: '2026-07-25', lines: LINES, confirm: true, idempotencyKey: 'pp-p' }), 'post');
  const rev = must(w.owner('wage_journal_reverse', { wageJournalPostId: post.wageJournalPostId, reason: 'Falsche Datei', idempotencyKey: 'pp-r' }), 'reverse');
  const e = w.deps.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ? AND id = ?').get(w.workspaceId, rev.reversalEntryId);
  assert.equal(e.description, 'Storno Lohnbuchung 2026-07-25: Falsche Datei');
  assert.deepEqual(rows(w, 'SELECT * FROM wage_journal_reversal_detail WHERE workspace_id = ?'), []);
});

const SETTLEMENT = {
  kind: 'insurer_bill', insurer: 'ak', entryDate: '2026-07-05', period: '2026-06', description: REASON,
  contributionsMinor: 120000, allowancesMinor: 43000, adminCostMinor: 2500, payableMinor: 79500, confirm: true, idempotencyKey: 'mv-s',
};

test('F2: under summary a settlement description is MOVED to payroll_settlement_detail and read back under hr.payroll', () => {
  const w = provisioned();
  const st = must(w.owner('payroll_settlement_post', SETTLEMENT), 'settlement');
  const detail = rows(w, 'SELECT * FROM payroll_settlement_detail WHERE workspace_id = ?');
  assert.equal(detail.length, 1);
  assert.equal(detail[0].payroll_settlement_id, st.payrollSettlementId);
  assert.equal(detail[0].description, REASON);
  assert.equal(detail[0].actor, 'studio');
  assert.deepEqual(leaks(w), [], 'the canary description reaches no ledger or bank row');
  assert.throws(() => w.deps.store.db.prepare("UPDATE payroll_settlement_detail SET description = 'x'").run(), /immutable/);
  assert.throws(() => w.deps.store.db.prepare('DELETE FROM payroll_settlement_detail').run(), /immutable/);
  const mine = must(w.owner('list_payroll_settlements', {}), 'owner list');
  assert.equal(mine.settlements[0].description, REASON);
  assert.equal(mine.withheld, undefined);
  const theirs = must(w.bookkeeper('list_payroll_settlements', {}), 'bookkeeper list');
  assert.equal(theirs.settlements[0].description, null);
  assert.deepEqual(theirs.withheld, { fields: ['settlements[].description'], capability: 'hr.payroll' });
});

test('F2: under per_person the description is the entry text as today, and no detail row is written', () => {
  const w = provisioned('per_person');
  const st = must(w.owner('payroll_settlement_post', { ...SETTLEMENT, description: 'AK Juni' }), 'settlement');
  const e = w.deps.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ? AND id = ?').get(w.workspaceId, st.entryId);
  assert.equal(e.description, 'AK Juni');
  assert.deepEqual(rows(w, 'SELECT * FROM payroll_settlement_detail WHERE workspace_id = ?'), []);
  assert.equal(must(w.owner('list_payroll_settlements', {}), 'list').settlements[0].description, undefined);
});

test('sweep: under summary the line texts of payroll.line_text = entry_description are moved to wage_journal_post_detail', () => {
  const w = provisioned();
  must(w.owner('settings_set', { key: 'payroll.line_text', value: 'entry_description', idempotencyKey: 'mv-lt' }), 'line_text');
  const post = must(w.owner('wage_journal_post', { entryDate: '2026-07-25', lines: LINES, confirm: true, idempotencyKey: 'mv-lt-p' }), 'post');
  const detail = w.deps.store.db.prepare('SELECT entry_description FROM wage_journal_post_detail WHERE workspace_id = ? AND wage_journal_post_id = ?').get(w.workspaceId, post.wageJournalPostId);
  assert.match(detail.entry_description, new RegExp(`Bruttolohn ${CANARY.first} ${CANARY.last}`));
  assert.deepEqual(leaks(w), []);
});

test('F3: the setting text says a batch TILL created comes back as one line and a payroll program batch still lands per person', () => {
  const d = settingDef('payroll.gl_detail')?.description;
  assert.match(d.en, /a salary payment TILL created \(a net-pay run or an advance\) comes back from the bank as one line/);
  assert.match(d.en, /A batch paid from the payroll program's own payment file still comes back one line per person/);
  assert.doesNotMatch(d.en, /a salary payment comes back as one line/);
  assert.match(d['de-CH'], /eine Lohnzahlung, die TILL erstellt hat \(ein Nettolohnlauf oder ein Vorschuss\), kommt von der Bank als eine Zeile zurück/);
  assert.match(d['de-CH'], /Eine Sammelzahlung aus der eigenen Zahlungsdatei des Lohnprogramms kommt weiterhin als eine Zeile pro Person zurück/);
});

/** A summary book with two employees, net pay on and a salary account; answers the run's world. */
function payWorld(fx) {
  const person = (name, input) => must(getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input }), name);
  person('settings_set', { key: 'payroll.gl_detail', value: 'summary', idempotencyKey: 'gl' });
  const emp = (first, last, iban, key) => {
    const id = must(fx.call('hr_employee_upsert', { employee: { firstName: first, lastName: last, employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: `${key}-e` }), 'employee').employeeId;
    must(fx.call('payroll_payout_profile_set', { employeeId: id, iban, idempotencyKey: `${key}-p` }), 'payout profile');
    return id;
  };
  const a = emp('Ilka', 'Sonnberg', IBAN_A, 'a');
  const b = emp('Remo', 'Fahrni', IBAN_B, 'b');
  person('settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'pay-on' });
  const bankAccountId = must(fx.call('create_bank_account', { name: 'Lohnkonto', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'bank' }), 'bank').bankAccountId;
  must(
    getAction('payroll_net_pay').run(fx.deps, { workspaceId: fx.workspaceId, runMonth: '2026-06', bankAccountId, lines: [{ employeeId: a, netMinor: 400000, iban: IBAN_A }, { employeeId: b, netMinor: 300000, iban: IBAN_B }], controlTotalMinor: 700000, confirm: true, idempotencyKey: 'np' }),
    'net pay',
  );
  return bankAccountId;
}

test('F4 §H-TENANT: another book importing the same PmtInfId and end-to-end ids is never claimed by this book\'s run', () => {
  const fx = fixture();
  payWorld(fx);
  // Book B on the same store, also under summary, with its own salary account and NO payroll payment of its own.
  const { workspaceId: other, accId } = mintWorkspace(fx.deps, 'Andere GmbH', 'ws-other');
  must(getAction('settings_set').run({ ...fx.deps, actor: 'studio' }, { workspaceId: other, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: 'gl-o' }), 'gl other');
  const otherBank = must(getAction('create_bank_account').run(fx.deps, { workspaceId: other, name: 'Konto B', iban: 'CH56 0483 5012 3456 7800 9', currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'bank-o' }), 'bank other').bankAccountId;
  // Book A's run, returned by the bank into book B's account: the same PmtInfId, the same end-to-end ids.
  for (const r of importPayrollReturns(fx, { into: { workspaceId: other, bankAccountId: otherBank } })) must(r, 'import into B');
  const db = fx.deps.store.db;
  const txn = db.prepare('SELECT amount_minor FROM bank_txn WHERE workspace_id = ? ORDER BY rowid').all(other);
  assert.deepEqual(txn.map((t) => t.amount_minor), [400000, 300000], 'book B fans the batch out per D81: nothing of book A claims it');
  const names = db.prepare('SELECT counterparty_name FROM bank_txn_detail WHERE workspace_id = ? ORDER BY rowid').all(other).map((d) => d.counterparty_name);
  assert.deepEqual(names, ['Ilka Sonnberg', 'Remo Fahrni']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bank_txn WHERE workspace_id = ?').get(fx.workspaceId).n, 0, 'book A received nothing');
});

test('F6: the merged bank line keeps the first member\'s identity: entry_key pinned', () => {
  const fx = fixture();
  payWorld(fx);
  for (const r of importPayrollReturns(fx, { returned: true })) must(r, 'import');
  const keys = fx.deps.store.db.prepare('SELECT entry_key, entry_ref, amount_minor FROM bank_txn WHERE workspace_id = ? ORDER BY rowid').all(fx.workspaceId);
  assert.deepEqual(keys, [
    { entry_key: 'asr:NP1-1', entry_ref: 'NP1', amount_minor: 700000 },
    { entry_key: 'nr:NR2', entry_ref: 'NR2', amount_minor: 400000 },
  ]);
});
