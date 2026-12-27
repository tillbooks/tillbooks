// @ts-nocheck
// V1 (ERP-ERRORS-2312): the same money is never opened twice. An opening of 2025 entered after that of 2026 used to
// be taken, and every account in it stood doubled from 2026 on, because the check read only entries up to its own day.
// It now asks for any LIVE opening on the account, earlier or later, whichever verb booked it.
// SYNTHETIC DATA ONLY: every name and figure is invented; the IBAN is the published SIX sample.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { liveOpeningsOn, BANK_OPENING_ENTRY_KEY_PREFIX } from '../../dist/core/ledger/liveOpenings.js';
import { BANK_OPENING_KEY_PREFIX } from '../../dist/core/banking/bankAccounts.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { grantRealBackup } from '../migration/backup-support.mjs';

function world(deps = freshDeps(), name = 'Beispiel Eröffnung GmbH') {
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
  const open = (year, bank, extra = {}) =>
    call('set_opening_balances', {
      asOf: `${year}-01-01`,
      lines: [{ account: '1020', debitMinor: bank }, { account: '2800', creditMinor: bank }],
      idempotencyKey: key(),
      ...extra,
    });
  const balance = (number) =>
    deps.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?`,
      )
      .get(workspaceId, accId(number)).n;
  const moves = (number) =>
    deps.store.db
      .prepare(
        `SELECT e.date, SUM(l.base_debit_minor - l.base_credit_minor) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? GROUP BY e.date`,
      )
      .all(workspaceId, accId(number));
  const entries = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n;
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  return { deps, workspaceId, accId, call, must, key, open, balance, moves, entries, ctx };
}

/** An opening of 1020 at 7'700 on 1.1.2026, booked by a migration. */
function migrated(w) {
  const csv = 'account,debitMinor,creditMinor\n1020,770000,0\n2800,0,770000\n';
  const fileId = w.must('files_upload', { title: 'Eröffnung', filename: 'eroeffnung.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: w.key() }).file.id;
  const planId = w.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: w.key() }).planId;
  w.must('migration_discover_source', { fileIds: [fileId], planId });
  const stepId = w.must('migration_set_scope', { planId, classes: [{ dataClass: 'opening_balances', include: true }], idempotencyKey: w.key() }).steps[0].stepId;
  for (const [scope, declaredMinor] of [['1020', 770_000], ['2800', -770_000]])
    w.must('migration_declare_control_total', { planId, stepId, kind: 'trial_balance_matches_source', scope, declaredMinor, idempotencyKey: w.key() });
  w.must('migration_trial_load_step', { planId, stepId, idempotencyKey: w.key() });
  const commit = { planId, stepId, idempotencyKey: w.key() };
  const { checkHash } = w.must('migration_commit_step', commit);
  grantRealBackup(w.deps, planId);
  w.must('migration_record_approval', { planId, stepId, checkHash, idempotencyKey: w.key() });
  return { planId, stepId, entryId: w.must('migration_commit_step', commit).openingEntryId };
}

/** The first balance of a bank account on 1020. */
function bankOpened(w, date = '2026-01-01') {
  const bank = w.must('create_bank_account', { name: 'Hausbank', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: w.accId('1020'), idempotencyKey: w.key() });
  return w.must('set_bank_opening_balance', { bankAccountId: bank.bankAccountId, amountMinor: 770_000, date, idempotencyKey: w.key() });
}

const reverse = (w, entryId, date) => w.must('reverse_entry', { entryId, ...(date === undefined ? {} : { date }), idempotencyKey: w.key() }).reversalId;

/** The refusal names the entry that stands and no way back, and nothing was written. */
function refused(w, res, { code = 'account_already_opened', entryId, number = '1020' }, before) {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, code, JSON.stringify(res));
  const hit = res.openings.find((o) => o.entryId === entryId && o.number === number);
  assert.ok(hit !== undefined, JSON.stringify(res));
  assert.doesNotMatch(JSON.stringify(res.openings), /wayBack|reverse_entry/);
  assert.ok(res.accounts.some((a) => a.number === number));
  assert.equal(w.entries(), before);
}

test('an opening of 2025 entered after that of 2026 is refused, and the bank stands once', () => {
  const w = world();
  const first = w.open(2026, 770_000);
  assert.equal(first.ok, true, JSON.stringify(first));
  const before = w.entries();
  const res = w.open(2025, 500_000);
  refused(w, res, { entryId: first.entryId }, before);
  assert.equal(res.asOf, '2025-01-01');
  assert.deepEqual(res.openings.map((o) => [o.number, o.entryId, o.date, o.balanceMinor, o.openedBy]), [
    ['1020', first.entryId, '2026-01-01', 770_000, 'opening_balances'],
    ['2800', first.entryId, '2026-01-01', -770_000, 'opening_balances'],
  ]);
  assert.doesNotMatch(res.reason, /reverse|back|leave/);
  assert.equal(w.balance('1020'), 770_000);
});

test('the preview, the import and its preview refuse it alike', () => {
  const w = world();
  assert.equal(w.open(2026, 770_000).ok, true);
  const before = w.entries();
  const lines = [{ account: '1020', debitMinor: 500_000 }, { account: '2800', creditMinor: 500_000 }];
  assert.equal(w.call('preview_opening_balances', { asOf: '2025-01-01', lines }).error, 'account_already_opened');
  const rows = [{ Konto: '1020', Saldo: '5000.00' }, { Konto: '2800', Saldo: '-5000.00' }];
  const file = { asOf: '2025-01-01', rows, mapping: { account: 'Konto', balance: 'Saldo' } };
  assert.equal(w.call('preview_opening_import', file).error, 'account_already_opened');
  // A file that does not post as it stands still shows its lines, which is what a person corrects.
  const open = w.must('preview_opening_import', { ...file, rows: [rows[0], { Konto: '1099', Saldo: '-5000.00' }] });
  assert.deepEqual([open.preview.unmapped.length, open.preview.balanced], [1, false]);
  const res = w.call('import_opening_balances', { ...file, idempotencyKey: w.key() });
  assert.equal(res.error, 'account_already_opened', JSON.stringify(res));
  assert.equal(w.entries(), before);
});

test('a reversed opening does not count, whatever the day of its storno; a storno taken back counts again', () => {
  const w = world();
  const first = w.open(2026, 770_000);
  const storno = w.must('reverse_entry', { entryId: first.entryId, idempotencyKey: w.key() });
  assert.deepEqual(liveOpeningsOn(w.ctx, [w.accId('1020')]), []);
  w.must('reverse_entry', { entryId: storno.reversalId, idempotencyKey: w.key() });
  assert.equal(liveOpeningsOn(w.ctx, [w.accId('1020')])[0].entryId, first.entryId);
  assert.equal(w.open(2025, 500_000).error, 'account_already_opened');

  const v = world(freshDeps(), 'Beispiel Zweites GmbH');
  const wrong = v.open(2026, 770_000);
  v.must('reverse_entry', { entryId: wrong.entryId, idempotencyKey: v.key() });
  const right = v.open(2025, 500_000);
  assert.equal(right.ok, true, JSON.stringify(right));
  assert.equal(v.balance('1020'), 500_000, 'the way on leads to one opening');
});

test('the first balance of a bank account in a later year counts too', () => {
  const w = world();
  const bank = w.must('create_bank_account', { name: 'Hausbank', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: w.accId('1020'), idempotencyKey: w.key() });
  const opened = w.must('set_bank_opening_balance', { bankAccountId: bank.bankAccountId, amountMinor: 770_000, date: '2026-01-01', idempotencyKey: w.key() });
  const before = w.entries();
  const res = w.open(2025, 500_000);
  refused(w, res, { entryId: opened.entryId }, before);
  assert.equal(res.openings[0].openedBy, 'bank_account');
  assert.equal(BANK_OPENING_ENTRY_KEY_PREFIX, BANK_OPENING_KEY_PREFIX, 'the ledger names the bank key the bank writes');
});

test('a typed, a migrated and a bank opening are each named with what booked them, also when reversed and back again', () => {
  const kinds = { opening_balances: (w) => w.open(2026, 770_000).entryId, migration: (w) => migrated(w).entryId, bank_account: (w) => bankOpened(w).entryId };
  for (const [openedBy, book] of Object.entries(kinds)) {
    const w = world(freshDeps(), `Beispiel ${openedBy} GmbH`);
    const entryId = book(w);
    const named = () => {
      const res = w.open(2025, 500_000);
      refused(w, res, { entryId }, w.entries());
      assert.equal(res.openings.find((o) => o.number === '1020').openedBy, openedBy);
    };
    named();
    const storno = reverse(w, entryId, '2026-01-01');
    reverse(w, storno, '2026-04-01');
    named();
    assert.equal(w.balance('1020'), 770_000);
  }
});

test('9100 is a clearing account and is never "opened"', () => {
  const w = world();
  const bank = w.must('create_bank_account', { name: 'Hausbank', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: w.accId('1020'), idempotencyKey: w.key() });
  w.must('set_bank_opening_balance', { bankAccountId: bank.bankAccountId, amountMinor: 770_000, date: '2026-01-01', idempotencyKey: w.key() });
  const res = w.call('set_opening_balances', { asOf: '2025-01-01', lines: [{ account: '1100', debitMinor: 100 }, { account: '9100', creditMinor: 100 }], idempotencyKey: w.key() });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test('a bank account in euros counts with its francs, and its storno frees the account', () => {
  const w = world();
  const euro = w.must('create_account', { number: '1025', name: 'Bank EUR', type: 'asset', idempotencyKey: w.key() });
  const bank = w.must('create_bank_account', { name: 'Eurokonto', iban: 'CH9300762011623852957', currency: 'EUR', ledgerAccountId: euro.accountId ?? euro.account.id, idempotencyKey: w.key() });
  w.must('set_bank_opening_balance', { bankAccountId: bank.bankAccountId, amountMinor: -1_000_000, currency: 'EUR', fxRate: '0.95', date: '2026-01-01', idempotencyKey: w.key() });
  const lines = [{ account: '1025', debitMinor: 100 }, { account: '2800', creditMinor: 100 }];
  const res = w.call('set_opening_balances', { asOf: '2025-01-01', lines, idempotencyKey: w.key() });
  assert.deepEqual([res.error, res.openings[0].balanceMinor, res.accounts], ['account_already_opened', -950_000, [{ number: '1025', balanceMinor: -950_000 }]]);
  w.must('reverse_entry', { entryId: res.openings[0].entryId, date: '2026-01-01', idempotencyKey: w.key() });
  assert.equal(w.call('set_opening_balances', { asOf: '2025-01-01', lines, idempotencyKey: w.key() }).ok, true);
});

// The critic's flows (24.12.2026): a sub-ledger opening adds to an account and is not the account's start.
test('a corrected sheet goes in again beside a stock valuation and an asset taken over', () => {
  const w = world();
  const sheet = (bank) =>
    w.call('set_opening_balances', {
      asOf: '2026-01-01',
      lines: [{ account: '1020', debitMinor: bank }, { account: '1200', debitMinor: 3_700_000 }, { account: '1500', debitMinor: 900_000 }, { account: '2800', creditMinor: bank + 4_600_000 }],
      idempotencyKey: w.key(),
    });
  const first = sheet(500_000);
  assert.equal(first.ok, true, JSON.stringify(first));
  const item = w.must('create_item', { name: 'Schraube', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: w.key() }).item.id;
  w.must('inventory_valuation_opening', { asOf: '2026-03-31', lines: [{ itemId: item, qty: 10, valueRappen: 4_000_000 }], idempotencyKey: w.key() });
  const categoryId = w.must('asset_category_create', {
    code: 'MA', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: w.accId('1500'),
    glAccumDeprAccountId: w.accId('1510'), glDeprExpenseAccountId: w.accId('6800'), idempotencyKey: w.key(),
  }).category.id;
  const assetId = w.must('asset_create', { categoryId, name: 'Presse', acquisitionDate: '2026-03-31', acquisitionCostRappen: 400_000, idempotencyKey: w.key() }).asset.id;
  w.must('asset_opening_balance', { assetId, date: '2026-03-31', costRappen: 400_000, accumulatedDeprRappen: 0, offsetAccountId: w.accId('2800'), idempotencyKey: w.key() });
  w.must('reverse_entry', { entryId: first.entryId, date: '2026-01-01', idempotencyKey: w.key() });
  assert.deepEqual(liveOpeningsOn(w.ctx, ['1200', '1500', '2800'].map(w.accId)), []);
  const again = sheet(550_000);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual([w.balance('1200'), w.balance('1500'), w.balance('1020')], [4_000_000, 1_300_000, 550_000]);
});

test('a difference put on an account that holds money is a position there; on a clearing or equity account it is not', () => {
  const w = world();
  const first = w.open(2026, 770_000);
  const before = w.entries();
  const set = (differenceAccount) => w.call('set_opening_balances', { asOf: '2025-01-01', lines: [{ account: '2000', creditMinor: 500_000 }], differenceAccount, idempotencyKey: w.key() });
  refused(w, set('1020'), { entryId: first.entryId }, before);
  refused(w, set(w.accId('1020')), { entryId: first.entryId }, before);
  assert.equal(set('2800').ok, true);
});

test('a difference on a debt that has its opening, and the import preview that names 1020 for the difference, are refused too', () => {
  const w = world();
  const first = w.open(2026, 770_000);
  const v = world(freshDeps(), 'Beispiel Schuld GmbH');
  const owed = v.call('set_opening_balances', { asOf: '2026-01-01', lines: [{ account: '1100', debitMinor: 40_000 }, { account: '2000', creditMinor: 40_000 }], idempotencyKey: v.key() });
  const before = v.entries();
  refused(v, v.call('set_opening_balances', { asOf: '2025-01-01', lines: [{ account: '1020', debitMinor: 500 }], differenceAccount: '2000', idempotencyKey: v.key() }), { entryId: owed.entryId, number: '2000' }, before);

  const res = w.call('preview_opening_import', { asOf: '2025-01-01', rows: [{ Konto: '2000', Saldo: '-5000.00' }], mapping: { account: 'Konto', balance: 'Saldo' }, differenceAccount: '1020' });
  assert.deepEqual([res.error, res.openings?.[0].entryId], ['account_already_opened', first.entryId]);
});

test('an EARLIER live opening counts even when the account stands at zero since', () => {
  const w = world();
  const first = w.open(2025, 500_000);
  w.must('post_entry', { date: '2025-06-30', source: 'manual', description: 'Rückzahlung', idempotencyKey: w.key(), lines: [{ account: w.accId('2800'), debit: 500_000 }, { account: w.accId('1020'), credit: 500_000 }] });
  assert.equal(w.balance('1020'), 0);
  const before = w.entries();
  refused(w, w.open(2026, 300_000), { entryId: first.entryId }, before);
});

test('an earlier opening whose balance still stands answers as before, and now names the entry too', () => {
  const w = world();
  const first = w.open(2025, 500_000);
  const before = w.entries();
  const res = w.open(2026, 300_000);
  refused(w, res, { code: 'account_already_has_balance', entryId: first.entryId }, before);
  assert.deepEqual(res.accounts, [{ number: '1020', balanceMinor: 500_000 }, { number: '2800', balanceMinor: -500_000 }]);
});

test('what is no opening does not count: later bookings, other accounts', () => {
  const w = world();
  w.must('post_entry', { date: '2026-03-01', source: 'manual', description: 'Einzahlung', idempotencyKey: w.key(), lines: [{ account: w.accId('1020'), debit: 900 }, { account: w.accId('3200'), credit: 900 }] });
  assert.equal(w.open(2025, 500_000).ok, true);
  const more = w.call('set_opening_balances', { asOf: '2026-01-01', lines: [{ account: '1100', debitMinor: 700 }, { account: '2000', creditMinor: 700 }], idempotencyKey: w.key() });
  assert.equal(more.ok, true, JSON.stringify(more));
});

test('a book that already holds two openings hears of both, with their sum', () => {
  const w = world();
  const a = w.open(2026, 770_000);
  const storno = w.must('reverse_entry', { entryId: a.entryId, date: '2026-01-01', idempotencyKey: w.key() });
  const b = w.open(2025, 500_000);
  w.must('reverse_entry', { entryId: storno.reversalId, date: '2026-01-01', idempotencyKey: w.key() });
  const res = w.open(2024, 100);
  assert.deepEqual([res.error, res.accounts], ['account_already_opened', [{ number: '1020', balanceMinor: 1_270_000 }, { number: '2800', balanceMinor: -1_270_000 }]]);
  assert.deepEqual(res.openings.filter((o) => o.number === '1020').map((o) => o.entryId), [b.entryId, a.entryId]);
});

test('an ordinary entry is no opening, whatever key its caller chose', () => {
  const w = world();
  for (const idempotencyKey of ['opening-balances:2026:x', 'bank-opening:x:y'])
    w.must('post_entry', { date: '2026-03-01', source: 'manual', description: 'Einzahlung', idempotencyKey, lines: [{ account: w.accId('1020'), debit: 900 }, { account: w.accId('3200'), credit: 900 }] });
  assert.deepEqual(liveOpeningsOn(w.ctx, [w.accId('1020')]), []);
});

test('the same call again replays its first answer and books nothing twice', () => {
  const w = world();
  const idempotencyKey = w.key();
  const first = w.open(2026, 770_000, { idempotencyKey });
  const before = w.entries();
  assert.deepEqual(w.open(2026, 770_000, { idempotencyKey }), first);
  assert.equal(w.entries(), before);
});

test('another company\'s opening is never seen, not even through its account id', () => {
  const deps = freshDeps();
  const other = world(deps, 'Nachbar Beispiel GmbH');
  const w = world(deps);
  assert.equal(other.open(2026, 770_000).ok, true);
  assert.deepEqual(liveOpeningsOn(w.ctx, [other.accId('1020')]), []);
  assert.equal(w.open(2025, 500_000).ok, true);
  const foreign = w.call('set_opening_balances', { asOf: '2024-01-01', lines: [{ account: '1100', debitMinor: 1 }], differenceAccount: other.accId('1020'), idempotencyKey: w.key() });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.openings, undefined, 'an account id of the other company answers nothing of its opening');
});

test('a difference account named by number is the company\'s own, also when a neighbour opened its books first', () => {
  const deps = freshDeps();
  world(deps, 'Nachbar Beispiel GmbH');
  const w = world(deps);
  const first = w.open(2026, 770_000);
  const before = w.entries();
  const res = w.call('set_opening_balances', { asOf: '2025-01-01', lines: [{ account: '2000', creditMinor: 500_000 }], differenceAccount: '1020', idempotencyKey: w.key() });
  refused(w, res, { entryId: first.entryId }, before);
});

test('a refusal reads only: nothing is booked, remembered or audited', () => {
  const w = world();
  w.open(2026, 770_000);
  const count = () => ['journal_entry', 'journal_line', 'audit_log', 'idempotency', 'idempotency_args'].map((t) => w.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const before = count();
  assert.equal(w.call('preview_opening_balances', { asOf: '2025-01-01', lines: [{ account: '1020', debitMinor: 1 }, { account: '2800', creditMinor: 1 }] }).error, 'account_already_opened');
  assert.deepEqual(count(), before);
});
