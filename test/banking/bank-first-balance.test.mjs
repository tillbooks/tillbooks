// @ts-nocheck
// The first balance of a bank account, two repairs (ERP-ERRORS-2312).
// V1, the bank's half: a balance sheet with 1020 in it, then the first balance of the bank account on 1020, booked the
// same money twice without a word. B4: a first balance that was reversed could not be entered again, and the account
// went on showing it.
// SYNTHETIC DATA ONLY: every name and figure is invented; the IBANs are the published SIX samples.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { toolFor } from '../../dist/api/mcp.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { PLAIN_IBAN, QR_IBAN } from './support.mjs';
import { grantRealBackup } from '../migration/backup-support.mjs';

function world(deps = freshDeps(), name = 'Beispiel Bank GmbH') {
  const { workspaceId, accId } = mintWorkspace(deps, name, `ws-${name}`);
  let k = 0;
  const key = () => `${name}-${(k += 1)}`;
  const call = (verb, input = {}) => getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId, ...input });
  const must = (verb, input = {}) => {
    const r = call(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  must('create_account', { number: '9100', name: 'Eröffnungsbilanz', type: 'equity', idempotencyKey: key() });
  const bank = (extra = {}) =>
    must('create_bank_account', { name: 'Hausbank', iban: PLAIN_IBAN, currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: key(), ...extra }).bankAccountId;
  const sheet = (year, minor, number = '1020') =>
    call('set_opening_balances', { asOf: `${year}-01-01`, lines: [{ account: number, debitMinor: minor }, { account: '2800', creditMinor: minor }], idempotencyKey: key() });
  const first = (bankAccountId, amountMinor, date = '2026-01-01', extra = {}) =>
    call('set_bank_opening_balance', { bankAccountId, amountMinor, date, idempotencyKey: key(), ...extra });
  const preview = (bankAccountId, amountMinor, date = '2026-01-01', extra = {}) => call('preview_bank_opening_balance', { bankAccountId, amountMinor, date, ...extra });
  const reverse = (entryId, date = '2026-01-01') => must('reverse_entry', { entryId, date, idempotencyKey: key() }).reversalId;
  const balance = (number) =>
    deps.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?`,
      )
      .get(workspaceId, accId(number)).n;
  const rows = () => ({
    entries: deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n,
    lines: deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(workspaceId).n,
    banks: deps.store.db.prepare('SELECT * FROM bank_account WHERE workspace_id = ? ORDER BY id').all(workspaceId),
  });
  const shown = (bankAccountId) => {
    const { bankAccount: b } = must('get_bank_account', { bankAccountId });
    assert.deepEqual(must('list_bank_accounts').bankAccounts.find((x) => x.id === bankAccountId), b, 'the list and the single read agree');
    return { minor: b.openingBalanceMinor, date: b.openingBalanceDate, entryId: b.openingEntryId, reversed: b.reversedOpeningEntryId };
  };
  /** The end of an entry's chain of stornos: what a person reverses to take back one that came to life again. */
  const liveEnd = (entryId) => {
    const next = deps.store.db.prepare('SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?').get(workspaceId, entryId);
    return next === undefined ? entryId : liveEnd(next.id);
  };
  /** An opening of 1020 at 7'700 on 1.1.2026, booked by a migration. */
  const migrated = () => {
    const csv = 'account,debitMinor,creditMinor\n1020,770000,0\n2800,0,770000\n';
    const fileId = must('files_upload', { title: 'Eröffnung', filename: 'eroeffnung.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: key() }).file.id;
    const planId = must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: key() }).planId;
    must('migration_discover_source', { fileIds: [fileId], planId });
    const stepId = must('migration_set_scope', { planId, classes: [{ dataClass: 'opening_balances', include: true }], idempotencyKey: key() }).steps[0].stepId;
    for (const [scope, declaredMinor] of [['1020', 770_000], ['2800', -770_000]])
      must('migration_declare_control_total', { planId, stepId, kind: 'trial_balance_matches_source', scope, declaredMinor, idempotencyKey: key() });
    must('migration_trial_load_step', { planId, stepId, idempotencyKey: key() });
    const commit = { planId, stepId, idempotencyKey: key() };
    const { checkHash } = must('migration_commit_step', commit);
    grantRealBackup(deps, planId);
    must('migration_record_approval', { planId, stepId, checkHash, idempotencyKey: key() });
    return { entryId: must('migration_commit_step', commit).openingEntryId };
  };
  return { deps, workspaceId, accId, call, must, key, bank, sheet, first, preview, reverse, balance, rows, shown, liveEnd, migrated };
}

const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

// --- V1: the bank's half ------------------------------------------------------------------------

for (const [name, year, date] of [
  ['the same day', 2026, '2026-01-01'],
  ['a sheet of an earlier year', 2025, '2026-01-01'],
  ['a sheet of a later year', 2027, '2026-03-15'],
]) {
  test(`V1: the opening balance sheet holds the account, so its first balance is refused and nothing is written: ${name}`, () => {
    const w = world();
    const bankAccountId = w.bank();
    const { entryId } = must(w.sheet(year, 1_000_000));
    const before = w.rows();
    for (const amount of [1_000_000, 250_000, -5_000, 0]) {
      for (const res of [w.first(bankAccountId, amount, date), w.preview(bankAccountId, amount, date)]) {
        assert.equal(res.error, 'account_already_opened', JSON.stringify(res));
        assert.deepEqual(res.accounts, [{ number: '1020', balanceMinor: 1_000_000 }]);
        assert.deepEqual(res.openings.map((o) => [o.entryId, o.date, o.balanceMinor, o.openedBy]), [[entryId, `${year}-01-01`, 1_000_000, 'opening_balances']]);
        assert.equal('wayBack' in res.openings[0], false, 'it names the entry and suggests nothing');
      }
    }
    assert.deepEqual(w.rows(), before);
    assert.deepEqual([w.balance('1020'), w.balance('9100')], [1_000_000, 0]);
  });
}

test('V1: a sheet without this account, or one that was reversed, does not stand in the way; a revived one does', () => {
  const w = world();
  const bankAccountId = w.bank();
  must(w.sheet(2026, 300_000, '1000'));
  assert.equal(must(w.preview(bankAccountId, 1_000)).posts, true);

  const other = world(freshDeps(), 'Beispiel Storno GmbH');
  const bank = other.bank();
  const { entryId } = must(other.sheet(2026, 1_000_000));
  const storno = other.reverse(entryId);
  assert.equal(must(other.preview(bank, 1_000)).posts, true);
  other.reverse(storno);
  assert.equal(other.first(bank, 1_000).error, 'account_already_opened');
  assert.equal(other.balance('1020'), 1_000_000);
});

test('V1: an IBAN and its QR-IBAN are one account: the first balance of the second is refused, archived or not', () => {
  const w = world();
  const a = w.bank();
  const { entryId } = must(w.first(a, 700_000));
  const b = w.bank({ name: 'Hausbank QR', iban: QR_IBAN });
  const before = w.rows();
  for (const res of [w.first(b, 700_000), w.preview(b, 700_000), w.first(b, 0)]) {
    assert.equal(res.error, 'account_already_opened', JSON.stringify(res));
    assert.deepEqual(res.openings.map((o) => [o.entryId, o.balanceMinor, o.openedBy]), [[entryId, 700_000, 'bank_account']]);
  }
  assert.deepEqual(w.rows(), before);
  w.must('archive_bank_account', { bankAccountId: a });
  assert.equal(w.first(b, 700_000).error, 'account_already_opened');
  assert.equal(w.balance('1020'), 700_000);
  w.reverse(entryId);
  must(w.first(b, 700_000));
  assert.equal(w.balance('1020'), 700_000, 'once the other one is reversed, this one is the opening');
  assert.equal(w.first(a, 700_000).error, 'account_already_opened');
});

test('V1: a book that already holds two first balances on one account corrects its start as one', () => {
  const w = world();
  const [a, b] = [w.bank(), w.bank({ name: 'Zweitbank', iban: QR_IBAN })];
  // The state an older version could book: both stand. Here by way of a storno taken back.
  const one = must(w.first(a, 712_000));
  const storno = w.reverse(one.entryId);
  const two = must(w.first(b, 50_000));
  w.reverse(storno);
  assert.equal(w.balance('1020'), 762_000);
  w.reverse(w.liveEnd(one.entryId));
  const before = w.rows();
  const res = w.first(a, 172_000);
  assert.deepEqual([res.error, res.openings.map((o) => o.entryId)], ['account_already_opened', [two.entryId]]);
  assert.deepEqual(w.rows(), before);
  w.reverse(two.entryId);
  must(w.first(a, 222_000));
  assert.deepEqual([w.balance('1020'), w.shown(a).minor, w.shown(b).minor], [222_000, 222_000, null]);
  assert.equal(w.first(b, 50_000).error, 'account_already_opened');
});

test('V1: nothing booked before a reversal lets a first balance in beside another opening, a sheet or a Bankkonto', () => {
  const w = world();
  const [a, b] = [w.bank(), w.bank({ name: 'Hausbank QR', iban: QR_IBAN })];
  // First B, reversed, then A, reversed, then B stands again: only B stands, and A stays out.
  const old = must(w.first(b, 700_000));
  const storno = w.reverse(old.entryId);
  w.reverse(must(w.first(a, 700_000)).entryId);
  w.reverse(storno);
  assert.equal(w.first(a, 700_000).error, 'account_already_opened');
  assert.equal(w.balance('1020'), 700_000);
  // The same with a balance sheet that came back to life beside it.
  const s2 = world(freshDeps(), 'Beispiel Blatt GmbH');
  const bank = s2.bank();
  const sheet = must(s2.sheet(2026, 700_000));
  const back = s2.reverse(sheet.entryId);
  const own = must(s2.first(bank, 700_000));
  s2.reverse(back);
  s2.reverse(own.entryId);
  assert.equal(s2.first(bank, 700_000).error, 'account_already_opened');
  assert.equal(s2.balance('1020'), 700_000);
});

test('V1: a migrated sheet and an overdraft in the sheet refuse alike, and two that stand are named with their sum', () => {
  const m = world(freshDeps(), 'Beispiel Umzug GmbH');
  const bank = m.bank();
  const { entryId } = m.migrated();
  const res = m.first(bank, 1_000);
  assert.deepEqual([res.error, res.openings.map((o) => [o.entryId, o.openedBy])], ['account_already_opened', [[entryId, 'migration']]]);

  const w = world();
  const overdrawn = w.bank();
  const minus = (year, minor) => w.call('set_opening_balances', { asOf: `${year}-01-01`, lines: [{ account: '1020', creditMinor: minor }, { account: '2800', debitMinor: minor }], idempotencyKey: w.key() });
  const first = must(minus(2026, 30_000));
  assert.deepEqual(w.first(overdrawn, -30_000).accounts, [{ number: '1020', balanceMinor: -30_000 }]);
  const storno = w.reverse(first.entryId);
  must(minus(2025, 20_000));
  w.reverse(storno);
  const both = w.first(overdrawn, -30_000);
  assert.deepEqual([both.openings.length, both.accounts], [2, [{ number: '1020', balanceMinor: -50_000 }]]);
});

test('V1: §H-TENANT, the balance sheet of another company does not count', () => {
  const deps = freshDeps();
  const w = world(deps);
  const other = world(deps, 'Beispiel Andere GmbH');
  must(other.sheet(2026, 900_000));
  must(w.first(w.bank(), 700_000));
  assert.deepEqual([w.balance('1020'), other.balance('1020')], [700_000, 900_000]);
});

test('V1: a first balance already booked replays under its key, also with a sheet entered since', () => {
  const w = world();
  const bankAccountId = w.bank();
  const input = { bankAccountId, amountMinor: 700_000, date: '2026-01-01', idempotencyKey: 'same' };
  const one = w.must('set_bank_opening_balance', input);
  w.reverse(one.entryId);
  must(w.sheet(2026, 700_000));
  const before = w.rows();
  assert.deepEqual(w.must('set_bank_opening_balance', input), one);
  assert.deepEqual(w.rows(), before);
  assert.equal(w.balance('1020'), 700_000);
});

// --- B4: a reversed first balance ---------------------------------------------------------------

test('B4: a wrong first balance is reversed and entered again, the account shows what stands, and the money is there once', () => {
  const w = world();
  const bankAccountId = w.bank();
  const wrong = must(w.first(bankAccountId, 712_000));
  assert.deepEqual(w.shown(bankAccountId), { minor: 712_000, date: '2026-01-01', entryId: wrong.entryId, reversed: undefined });

  w.reverse(wrong.entryId);
  assert.deepEqual(w.shown(bankAccountId), { minor: null, date: null, entryId: null, reversed: wrong.entryId }, 'a reversed balance is not shown as standing');
  assert.equal(must(w.preview(bankAccountId, 172_000)).baseAmountMinor, 172_000);

  const right = must(w.first(bankAccountId, 172_000, '2026-01-01'));
  assert.notEqual(right.entryId, wrong.entryId);
  assert.deepEqual(w.shown(bankAccountId), { minor: 172_000, date: '2026-01-01', entryId: right.entryId, reversed: undefined });
  assert.deepEqual([w.balance('1020'), w.balance('9100')], [172_000, -172_000]);

  const before = w.rows();
  const third = w.first(bankAccountId, 999);
  assert.deepEqual([third.error, third.openingEntryId, third.openingBalanceMinor], ['opening_balance_already_set', right.entryId, 172_000]);
  assert.deepEqual(w.rows(), before, 'the one that stands still refuses a second');

  w.reverse(right.entryId);
  must(w.first(bankAccountId, 180_000));
  assert.equal(w.balance('1020'), 180_000, 'as often as needed');
});

test('B4: a storno taken back makes the first balance stand again, whichever one it is', () => {
  const w = world();
  const bankAccountId = w.bank();
  const one = must(w.first(bankAccountId, 712_000));
  const storno = w.reverse(one.entryId);
  const two = must(w.first(bankAccountId, 172_000));
  w.reverse(two.entryId);
  w.reverse(storno);
  assert.deepEqual(w.shown(bankAccountId), { minor: 712_000, date: '2026-01-01', entryId: one.entryId, reversed: undefined });
  const before = w.rows();
  const res = w.first(bankAccountId, 172_000);
  assert.deepEqual([res.error, res.openingEntryId, res.openingBalanceMinor], ['opening_balance_already_set', one.entryId, 712_000]);
  assert.equal(w.preview(bankAccountId, 172_000).error, 'opening_balance_already_set');
  assert.deepEqual(w.rows(), before);
  assert.equal(w.balance('1020'), 712_000);
});

test('B4: an overdraft and a euro account show and re-enter in their own currency', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', quoteCurrency: 'CHF', rate: '0.95', asOf: '2026-01-01', method: 'daily', idempotencyKey: w.key() });
  w.must('create_account', { number: '1021', name: 'Bank EUR', type: 'asset', idempotencyKey: w.key() });
  const bankAccountId = w.bank({ currency: 'EUR', ledgerAccountId: w.accId('1021') });
  const one = must(w.first(bankAccountId, -40_000));
  assert.equal(w.shown(bankAccountId).minor, -40_000);
  const storno = w.reverse(one.entryId);
  must(w.first(bankAccountId, 100_000));
  assert.equal(w.shown(bankAccountId).minor, 100_000);
  assert.equal(w.balance('1021'), 95_000);
  w.reverse(w.shown(bankAccountId).entryId);
  w.reverse(storno);
  assert.equal(w.shown(bankAccountId).minor, -40_000, 'euros, not the francs of the entry');
});

test('B4: a first balance of 0.00 after a reversed one is kept, books nothing, and stays open for the real figure', () => {
  const w = world();
  const bankAccountId = w.bank();
  const one = must(w.first(bankAccountId, 712_000));
  w.reverse(one.entryId);
  assert.equal(must(w.first(bankAccountId, 0, '2026-02-01')).posted, false);
  assert.deepEqual(w.shown(bankAccountId), { minor: 0, date: '2026-02-01', entryId: null, reversed: one.entryId });
  must(w.first(bankAccountId, 172_000));
  assert.equal(w.balance('1020'), 172_000);
});

test('B4: after a storno a sheet with the account stands in the way, and the details are free again (B1, 24.12.2026)', () => {
  const w = world();
  const bankAccountId = w.bank();
  w.reverse(must(w.first(bankAccountId, 712_000)).entryId);
  for (const [there, back] of [[{ iban: QR_IBAN }, { iban: PLAIN_IBAN }], [{ currency: 'EUR' }, { currency: 'CHF' }]]) {
    must(w.call('update_bank_account', { bankAccountId, ...there }));
    must(w.call('update_bank_account', { bankAccountId, ...back }));
  }
  must(w.sheet(2026, 172_000));
  assert.equal(w.first(bankAccountId, 172_000).error, 'account_already_opened');
  assert.equal(w.balance('1020'), 172_000);
});

test('B4: a reversed first balance is not mistaken for the one another Bankkonto has standing on the same account', () => {
  const w = world();
  const [a, b] = [w.bank(), w.bank({ name: 'Zweitbank', iban: QR_IBAN })];
  const one = must(w.first(a, 712_000));
  w.reverse(one.entryId);
  const two = must(w.first(b, 50_000));
  assert.deepEqual([w.shown(a).minor, w.shown(a).entryId, w.shown(a).reversed], [null, null, one.entryId]);
  assert.deepEqual([w.shown(b).minor, w.shown(b).entryId], [50_000, two.entryId]);
});

test('B4: the tool list itself says how to correct, and nothing in it forbids the second entry', () => {
  const tool = toolFor(getAction('set_bank_opening_balance'));
  assert.match(tool.description, /reverse its entry .* call this again with a NEW idempotencyKey/);
  assert.doesNotMatch(tool.description, /never a second/);
});

test('B4: append-only, the reversed entries stay in the journal as they were', () => {
  const w = world();
  const bankAccountId = w.bank();
  const one = must(w.first(bankAccountId, 712_000));
  const read = () => w.deps.store.db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(one.entryId);
  const booked = read();
  w.reverse(one.entryId);
  must(w.first(bankAccountId, 172_000));
  assert.deepEqual(read(), booked);
  assert.equal(w.rows().entries, 3, 'the first balance, its storno and the new one');
});
