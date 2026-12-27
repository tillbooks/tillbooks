/**
 * G22 §11.5, unit 2 of the page «Abschluss»: a person and a date per step (`closing_assign`), the step Belege, the
 * correction of a typed rate nothing used (`exchange_rate_correct`) and the drafts that change (`accrual_update`,
 * `provision_update`). What must bite: nothing posted moves, a used rate never changes, a lock holds, one key acts
 * once, and no other workspace is read or written.
 * SYNTHETIC BY CONSTRUCTION: every company, person, amount and rate is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const { getAction } = await import('../../dist/api/registry.js');
const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
const { sequenceIdGen } = await import('../../dist/core/ids.js');
const { RATE_STAMPS, RATE_STAMP_EXEMPT } = await import('../../dist/core/fx/index.js');

const must = (res, what) => {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
};
let seq = 0;
const key = (tag) => `cp-${tag}-${(seq += 1)}`;

function book(deps, name, setNow) {
  const workspaceId = must(getAction('create_workspace').run(deps, { name, idempotencyKey: key('ws') }), 'create').workspaceId;
  const w = { deps, wid: workspaceId, at: setNow, db: deps.store.db };
  w.call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  w.write = (verb, input) => must(w.call(verb, { ...input, idempotencyKey: key(verb) }), verb);
  w.refuse = (verb, input) => w.call(verb, { ...input, idempotencyKey: key(verb) });
  w.accId = (number) => w.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  w.post = (date, debit, credit, minor, extra = {}) =>
    w.write('post_entry', { date, source: 'manual', description: 'Beispielbuchung', ...extra, lines: [{ account: w.accId(debit), debit: minor }, { account: w.accId(credit), credit: minor }] });
  w.step = (period, id) => must(w.call('closing_get', { period }), 'closing_get').steps.find((s) => s.stepId === id);
  w.invite = (email) => {
    w.write('invite_member', { email, role: 'bookkeeper' });
    return must(w.call('list_members'), 'members').members.find((m) => m.email === email);
  };
  return w;
}

function world(at = '2026-01-05T09:00:00.000Z') {
  let now = at;
  const clock = { now: () => now };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const w = book(deps, 'Tannhof Beispiel GmbH', (t) => { now = t; });
  w.second = () => book(deps, 'Zweitbuch Beispiel AG', w.at);
  return w;
}

const table = (w, name) => JSON.stringify(w.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
const rows = (w, name) => w.db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;

// --- a person and a date -------------------------------------------------------------------------

test('a step gets a person and a date, each alone too, and null takes one away', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  const anna = w.invite('anna.beispiel@example.com');
  assert.equal(w.step('2026-01', 'accruals').assignment, null);
  const first = w.write('closing_assign', { period: '2026-01', stepId: 'accruals', assigneeUserId: anna.userId });
  assert.deepEqual([first.assignment.userId, first.assignment.carried, first.assignment.dueAt, first.previous], [anna.userId, false, null, null]);
  assert.equal(w.step('2026-01', 'accruals').dueAt, '2026-02-10', 'the date of the month stands');
  w.write('closing_assign', { period: '2026-01', stepId: 'accruals', dueAt: '2026-02-06' });
  const both = w.step('2026-01', 'accruals');
  assert.deepEqual([both.assignment.userId, both.assignment.dueAt, both.dueAt], [anna.userId, '2026-02-06', '2026-02-06']);
  w.write('closing_assign', { period: '2026-01', stepId: 'accruals', assigneeUserId: null });
  assert.deepEqual([w.step('2026-01', 'accruals').assignment.userId, w.step('2026-01', 'accruals').dueAt], [null, '2026-02-06']);
  w.write('closing_assign', { period: '2026-01', stepId: 'accruals', dueAt: null });
  assert.equal(w.step('2026-01', 'accruals').assignment, null);
  assert.equal(rows(w, 'closing_assignment'), 4, 'every change stays on record');
});

test('naming a person settles nothing: every step reads as before, but for its plan', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const anna = w.invite('anna.beispiel@example.com');
  const plain = () => must(w.call('closing_get', { period: '2026-01' }), 'get').steps.map(({ assignment, ...s }) => s);
  const before = JSON.stringify(plain());
  const ledger = [table(w, 'journal_entry'), table(w, 'journal_line'), table(w, 'period_lock')];
  for (const s of plain()) w.write('closing_assign', { period: '2026-01', stepId: s.stepId, assigneeUserId: anna.userId });
  assert.equal(JSON.stringify(plain()), before);
  assert.deepEqual([table(w, 'journal_entry'), table(w, 'journal_line'), table(w, 'period_lock')], ledger);
});

test('the person stays from month to month, the date does not; a month that names nobody stays empty; the setting ends it', () => {
  const w = world();
  w.at('2026-05-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const anna = w.invite('anna.beispiel@example.com');
  w.write('closing_assign', { period: '2026-01', stepId: 'bank', assigneeUserId: anna.userId, dueAt: '2026-02-05' });
  const march = w.step('2026-03', 'bank').assignment;
  assert.deepEqual([march.userId, march.carried, march.dueAt], [anna.userId, true, null]);
  assert.equal(w.step('2025-12', 'bank').assignment, null, 'never backwards');
  assert.equal(w.step('2026-03', 'entries').assignment, null, 'only that step');
  assert.equal(w.step('2026', 'bank_balance').assignment, null, 'a year is planned on its own');
  // A date alone makes the row this month's own and keeps the person who showed.
  w.write('closing_assign', { period: '2026-03', stepId: 'bank', dueAt: '2026-04-04' });
  assert.deepEqual([w.step('2026-03', 'bank').assignment.userId, w.step('2026-03', 'bank').assignment.carried], [anna.userId, false]);
  w.write('closing_assign', { period: '2026-02', stepId: 'bank', assigneeUserId: null });
  assert.equal(w.step('2026-02', 'bank').assignment, null);
  w.write('settings_set', { key: 'closing.keep_person', value: 'off' });
  assert.equal(w.step('2026-04', 'bank').assignment, null);
  assert.equal(w.step('2026-03', 'bank').assignment.userId, anna.userId, 'a named one stays');
});

test('somebody who may not act any more is not carried on and cannot be named', () => {
  const w = world();
  w.at('2026-03-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const anna = w.invite('anna.beispiel@example.com');
  w.write('closing_assign', { period: '2026-01', stepId: 'bank', assigneeUserId: anna.userId });
  w.write('set_member_suspended', { memberId: anna.memberId, suspended: true, reason: 'Beispiel' });
  assert.equal(w.step('2026-02', 'bank').assignment, null);
  assert.equal(w.step('2026-01', 'bank').assignment.userId, anna.userId, 'what was planned stays readable');
  assert.equal(w.refuse('closing_assign', { period: '2026-02', stepId: 'bank', assigneeUserId: anna.userId }).error, 'invalid_assignee');
  assert.equal(w.refuse('closing_assign', { period: '2026-02', stepId: 'bank', assigneeUserId: 'user_nobody' }).error, 'invalid_assignee');
});

test('MWST: no own date moves the statutory day, an earlier one counts', () => {
  const w = world();
  w.write('vat_seed_defaults', {});
  w.write('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  w.at('2026-04-04T09:00:00.000Z');
  const statutory = w.step('2026-03', 'vat').dueAt;
  w.write('closing_assign', { period: '2026-03', stepId: 'vat', dueAt: '2026-12-31' });
  assert.equal(w.step('2026-03', 'vat').dueAt, statutory);
  w.write('closing_assign', { period: '2026-03', stepId: 'vat', dueAt: '2026-04-20' });
  assert.equal(w.step('2026-03', 'vat').dueAt, '2026-04-20');
});

test('refusals write nothing: a locked month or year, an unknown step or period, a bad day, nothing named', () => {
  const w = world();
  w.at('2026-03-03T09:00:00.000Z');
  w.write('close_month', { period: '2026-01' });
  const no = (input, error) => assert.equal(w.refuse('closing_assign', input).error, error, JSON.stringify(input));
  no({ period: '2026-01', stepId: 'bank', dueAt: '2026-02-05' }, 'period_locked');
  no({ period: '2026-02', stepId: 'bank_balance', dueAt: '2026-03-05' }, 'invalid_step');
  no({ period: '2026', stepId: 'bank', dueAt: '2026-03-05' }, 'invalid_step');
  no({ period: '2026-13', stepId: 'bank', dueAt: '2026-03-05' }, 'invalid_period');
  no({ period: '2026-02', stepId: 'bank', dueAt: '2026-02-30' }, 'invalid_input');
  no({ period: '2026-02', stepId: 'bank' }, 'invalid_input');
  w.write('settings_set', { key: 'closing.step_receipts', value: 'off' });
  no({ period: '2026-02', stepId: 'receipts', dueAt: '2026-03-05' }, 'invalid_step');
  w.write('close_year', { year: '2025' });
  no({ period: '2025', stepId: 'months', dueAt: '2026-03-05' }, 'period_locked');
  no({ period: '2025-11', stepId: 'bank', dueAt: '2026-03-05' }, 'period_locked');
  assert.equal(rows(w, 'closing_assignment'), 0);
});

test('one key plans once, also after the month was closed; the table refuses UPDATE and DELETE', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  const input = { period: '2026-01', stepId: 'bank', dueAt: '2026-02-05', idempotencyKey: 'once' };
  const first = must(w.call('closing_assign', input), 'assign');
  w.write('close_month', { period: '2026-01' });
  assert.deepEqual(w.call('closing_assign', input), first);
  assert.equal(rows(w, 'closing_assignment'), 1);
  assert.throws(() => w.db.prepare("UPDATE closing_assignment SET due_at = '2026-02-06'").run(), /append_only/);
  assert.throws(() => w.db.prepare('DELETE FROM closing_assignment').run(), /append_only/);
});

test('§H-TENANT: the other book neither sees a plan nor lends its people', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  const other = w.second();
  const bruno = other.invite('bruno.beispiel@example.com');
  assert.equal(w.refuse('closing_assign', { period: '2026-01', stepId: 'bank', assigneeUserId: bruno.userId }).error, 'invalid_assignee');
  other.write('closing_assign', { period: '2026-01', stepId: 'bank', assigneeUserId: bruno.userId, dueAt: '2026-02-04' });
  assert.equal(w.step('2026-01', 'bank').assignment, null);
  assert.equal(w.step('2026-02', 'bank').assignment, null, 'nor carried over');
  // Somebody who works in both books is still planned in each one on its own.
  assert.equal(w.invite('bruno.beispiel@example.com').userId, bruno.userId);
  assert.deepEqual([w.step('2026-01', 'bank').assignment, w.step('2026-02', 'bank').assignment], [null, null]);
});

// --- the step Belege -----------------------------------------------------------------------------

/** One booked bank line on an account, or booked bank charges when `account` says so. Written as an import leaves it. */
function bankLines(w, lines) {
  w.post('2026-01-02', '1020', '2800', 900_000);
  const a = w.write('create_bank_account', { name: 'Musterbank Konto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: w.accId('1020') });
  const id = a.bankAccount?.id ?? a.bankAccountId ?? a.id;
  w.db.prepare(
    `INSERT INTO bank_statement (id, workspace_id, bank_account_id, message_type, statement_id, page_number, last_page_ind, content_hash, from_date, to_date, opening_balance_minor, closing_balance_minor, balance_currency, txn_count, imported_by, imported_at)
     VALUES (?, ?, ?, 'camt053', 'BSP-1', 1, 1, '', '2026-01-01', '2026-02-28', 0, 0, 'CHF', 0, 'studio', '2026-02-01T00:00:00.000Z')`,
  ).run(`st-${w.wid}`, w.wid, id);
  return lines.map(({ date, account, book = true }, i) => {
    const txn = `tx-${w.wid}-${i}`;
    w.db.prepare(
      `INSERT INTO bank_txn (id, workspace_id, bank_account_id, statement_id, entry_key, amount_minor, currency, credit_debit, booking_date, value_date, classification, created_at)
       VALUES (?, ?, ?, ?, ?, 4500, 'CHF', 'DBIT', ?, ?, 'debit', '2026-02-01T00:00:00.000Z')`,
    ).run(txn, w.wid, id, `st-${w.wid}`, `k${i}`, date, date);
    if (book) w.write('book_bank_line', { bankTxnId: txn, target: { kind: 'accounts', legs: [{ accountId: w.accId(account), amountMinor: 4500 }] } });
    return txn;
  });
}

test('Belege: counts the booked lines of the month without a receipt, exactly as the bank list does, bank charges left out', () => {
  const w = world('2026-03-03T09:00:00.000Z');
  assert.deepEqual([w.step('2026-01', 'receipts').state, w.step('2026-01', 'receipts').code, w.step('2026-01', 'receipts').by.kind], ['not_needed', 'no_lines', 'books']);
  const charges = '6900';
  const [first] = bankLines(w, [
    { date: '2026-01-31', account: '6500' },
    { date: '2026-01-01', account: '6500' },
    { date: '2026-02-01', account: '6500' },
    { date: '2026-01-15', account: '6500', book: false },
    { date: '2026-01-16', account: charges },
  ]);
  w.db.prepare('UPDATE account SET statement_is_voucher = 1 WHERE workspace_id = ? AND number = ?').run(w.wid, charges);
  const s = w.step('2026-01', 'receipts');
  assert.deepEqual([s.state, s.code, s.count, s.total, s.by], ['open', 'missing', 2, 2, null]);
  const list = must(w.call('list_bank_inbox', { facet: 'no_receipt', from: '2026-01-01', to: '2026-01-31' }), 'inbox');
  assert.equal(list.total, 2);
  assert.ok(list.lines.every((l) => l.needsReceipt === true), 'the filter is the rule each line states');
  const all = must(w.call('list_bank_inbox', { status: 'all', from: '2026-01-01', to: '2026-01-31' }), 'inbox');
  assert.equal(all.lines.filter((l) => l.needsReceipt).length, 2);
  const file = w.write('files_upload', { filename: 'beispielbeleg.txt', mime: 'text/plain', contentBase64: Buffer.from('Beispielbeleg').toString('base64') });
  w.write('files_link', { fileId: file.file?.id ?? file.fileId, entityKind: 'bank_txn', entityId: first });
  assert.equal(w.step('2026-01', 'receipts').count, 1);
  // A month closes with receipts missing: the step informs, it is no lock.
  assert.equal(w.refuse('close_month', { period: '2026-01' }).ok, true);
});

test('Belege is a setting, and another book adds nothing to it', () => {
  const w = world('2026-03-03T09:00:00.000Z');
  const other = w.second();
  bankLines(other, [{ date: '2026-01-10', account: '6500' }]);
  assert.equal(other.step('2026-01', 'receipts').count, 1);
  assert.equal(w.step('2026-01', 'receipts').code, 'no_lines');
  w.write('settings_set', { key: 'closing.step_receipts', value: 'off' });
  assert.equal(w.step('2026-01', 'receipts'), undefined);
});

// --- a typed rate --------------------------------------------------------------------------------

const rateOf = (w, id) => w.db.prepare('SELECT rate, rate_scaled FROM exchange_rate WHERE id = ?').get(id);
const typed = (w, rate, asOf = '2026-01-31', source = 'manual') => w.write('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source }).rateId;

test('a typed rate nothing used changes and goes away, and each change stays on record', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const id = typed(w, '0.9300');
  const changed = w.write('exchange_rate_correct', { rateId: id, rate: '0.9310' });
  assert.deepEqual([Number(changed.rate), Number(changed.previousRate)], [0.931, 0.93]);
  assert.equal(rateOf(w, id).rate_scaled, 931_000_000_000, 'the figure the books compute with moves too');
  assert.equal(must(w.call('get_exchange_rate', { currency: 'EUR', date: '2026-01-31' }), 'rate').rate, changed.rate, 'the resolver prices with the new one');
  w.write('exchange_rate_correct', { rateId: id, rate: null });
  assert.equal(rateOf(w, id), undefined);
  assert.equal(w.call('get_exchange_rate', { currency: 'EUR', date: '2026-01-31' }).ok, false);
  assert.deepEqual(w.db.prepare('SELECT old_rate, new_rate FROM exchange_rate_change ORDER BY rowid').all().map((r) => [Number(r.old_rate), r.new_rate === null ? null : Number(r.new_rate)]), [[0.93, 0.931], [0.931, null]]);
  assert.throws(() => w.db.prepare('DELETE FROM exchange_rate_change').run(), /append_only/);
  assert.equal(w.refuse('exchange_rate_correct', { rateId: id, rate: '0.9' }).error, 'not_found');
});

test('a rate that priced an entry never changes, and the entry keeps every figure', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const id = typed(w, '0.9300');
  w.post('2026-01-31', '1100', '3000', 100_000, { currency: 'EUR' });
  const before = [table(w, 'journal_entry'), table(w, 'journal_line'), table(w, 'exchange_rate')];
  for (const rate of ['0.9400', null]) {
    const res = w.refuse('exchange_rate_correct', { rateId: id, rate });
    assert.deepEqual([res.error, res.usedBy], ['rate_in_use', 'journal_line']);
  }
  assert.deepEqual([table(w, 'journal_entry'), table(w, 'journal_line'), table(w, 'exchange_rate')], before);
  assert.equal(rows(w, 'exchange_rate_change'), 0);
});

test('a rate a standing revaluation used never changes, though its entries carry no rate; reversed it does, unless blocked', () => {
  const w = world();
  w.post('2026-01-10', '1100', '3000', 100_000, { currency: 'EUR', fxRate: '0.9400' });
  w.at('2026-02-03T09:00:00.000Z');
  const id = typed(w, '0.9300');
  const run = w.write('post_fx_revaluation', { periodEnd: '2026-01-31' });
  assert.deepEqual([w.refuse('exchange_rate_correct', { rateId: id, rate: '0.9500' }).error, w.refuse('exchange_rate_correct', { rateId: id, rate: '0.9500' }).usedBy], ['rate_in_use', 'fx_revaluation']);
  w.write('fx_revaluation_reverse', { runId: run.runId });
  w.write('settings_set', { key: 'closing.revalue_after_reversal', value: 'blocked' });
  assert.equal(w.refuse('exchange_rate_correct', { rateId: id, rate: null }).error, 'rate_in_use');
  w.write('settings_set', { key: 'closing.revalue_after_reversal', value: 'allowed' });
  const before = [table(w, 'journal_entry'), table(w, 'journal_line')];
  w.write('exchange_rate_correct', { rateId: id, rate: '0.9500' });
  assert.deepEqual([table(w, 'journal_entry'), table(w, 'journal_line')], before, 'the reversed entries keep every figure');
});

test('the use is asked in this book only, and a revaluation up to 31 days after the rate counts', () => {
  const w = world('2026-04-03T09:00:00.000Z');
  const id = typed(w, '0.9300');
  const other = w.second();
  typed(other, '0.9300');
  other.post('2026-01-10', '1100', '3000', 100_000, { currency: 'EUR', fxRate: '0.9400' });
  assert.notEqual(other.write('post_fx_revaluation', { periodEnd: '2026-01-31' }).runId, null, 'their run stands');
  w.write('exchange_rate_correct', { rateId: id, rate: '0.9310' });
  w.post('2026-01-10', '1100', '3000', 100_000, { currency: 'EUR', fxRate: '0.9400' });
  w.write('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9350', asOf: '2026-03-02', source: 'manual' });
  w.write('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9360', asOf: '2026-03-04', source: 'manual' });
  const near = typed(w, '0.9320', '2026-01-29');
  const far = typed(w, '0.9330', '2026-01-28');
  w.db.prepare("INSERT INTO fx_revaluation (id, workspace_id, period_end, total_unrealised_minor, idempotency_key, posted_at) SELECT 'probe', workspace_id, '2026-03-01', 0, 'probe', '2026-03-01' FROM exchange_rate WHERE id = ?").run(id);
  assert.equal(w.refuse('exchange_rate_correct', { rateId: near, rate: '0.94' }).usedBy, 'fx_revaluation', '31 days');
  assert.equal(w.refuse('exchange_rate_correct', { rateId: far, rate: '0.94' }).ok, true, '32 days');
  const later = typed(w, '0.9370', '2026-03-03');
  assert.equal(w.refuse('exchange_rate_correct', { rateId: later, rate: '0.94' }).ok, true, 'a revaluation before the rate never used it');
});

test('a proposal that waits was drafted at the rate: decided first; another currency or another book does not hold it', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const id = typed(w, '0.9300');
  const other = w.second();
  const put = (wid, cardId, tool, payload) =>
    w.db.prepare("INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at) VALUES (?, ?, 'agent', 'post', ?, ?, 'pending', ?, '2026-02-03')").run(cardId, wid, tool, JSON.stringify(payload), cardId);
  put(other.wid, 'card-other', 'post_entry', { currency: 'EUR' });
  put(w.wid, 'card-usd', 'post_entry', { currency: 'USD' });
  w.write('exchange_rate_correct', { rateId: id, rate: '0.9310' });
  for (const [cardId, tool, payload] of [['card-eur', 'post_entry', { currency: 'EUR' }], ['card-reval', 'post_fx_revaluation', { periodEnd: '2026-01-31' }]]) {
    put(w.wid, cardId, tool, payload);
    const res = w.refuse('exchange_rate_correct', { rateId: id, rate: '0.9400' });
    assert.deepEqual([res.error, res.usedBy], ['rate_in_use', 'agent_action'], tool);
    w.db.prepare("UPDATE agent_action SET status = 'rejected' WHERE id = ?").run(cardId);
  }
  w.write('exchange_rate_correct', { rateId: id, rate: '0.9400' });
});

test('a proposal that names a record in the currency by its id, or the currency only in its pin, holds the rate too', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const id = typed(w, '0.9300');
  const other = w.second();
  const account = (b, currency) => b.write('create_bank_account', { name: `Beispielkonto ${currency}`, iban: currency === 'EUR' ? 'CH9300762011623852957' : 'CH5604835012345678009', currency, ledgerAccountId: b.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(b.wid).id });
  const idOf = (r) => r.bankAccount?.id ?? r.bankAccountId;
  const [eur, chf, theirs] = [idOf(account(w, 'EUR')), idOf(account(w, 'CHF')), idOf(account(other, 'EUR'))];
  const put = (cardId, payload, pin = null) =>
    w.db.prepare("INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, pin_json, status, idempotency_key, created_at) VALUES (?, ?, 'agent', 'post', 'book_bank_line', ?, ?, 'pending', ?, '2026-02-03')").run(cardId, w.wid, JSON.stringify(payload), pin, cardId);
  put('card-free', { bankAccountId: chf, deep: { other: [theirs] } });
  w.write('exchange_rate_correct', { rateId: id, rate: '0.9310' });
  for (const [cardId, payload, pin] of [['card-id', { deep: { rows: [eur] } }, null], ['card-pin', { documentId: 'x' }, JSON.stringify({ digest: 'x', figures: { currency: 'EUR' } })]]) {
    put(cardId, payload, pin);
    const res = w.refuse('exchange_rate_correct', { rateId: id, rate: '0.9400' });
    assert.deepEqual([res.error, res.usedBy], ['rate_in_use', 'agent_action'], cardId);
    w.db.prepare("UPDATE agent_action SET status = 'rejected', committed_at = NULL WHERE id = ?").run(cardId);
  }
  w.write('exchange_rate_correct', { rateId: id, rate: '0.9400' });
});

test('a corrected rate and a changed draft are in the audit trail', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const audited = (kind, id) => w.db.prepare('SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = ? AND entity_id = ? ORDER BY rowid').all(w.wid, kind, id).map((r) => r.action);
  const rate = typed(w, '0.9300');
  w.write('exchange_rate_correct', { rateId: rate, rate: '0.9400' });
  w.write('exchange_rate_correct', { rateId: rate, rate: null });
  assert.deepEqual(audited('exchange_rate', rate).slice(-2), ['correct', 'withdraw']);
  const { id } = accrual(w);
  w.write('accrual_update', { accrualId: id, amountMinor: 81_000 });
  assert.equal(audited('accrual', id).at(-1), 'update');
});

test('without the right neither a rate changes nor a step is planned', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const id = typed(w, '0.9300');
  w.write('invite_member', { email: 'gast.beispiel@example.com', role: 'viewer' });
  const guest = must(w.call('list_members'), 'members').members.find((m) => m.email === 'gast.beispiel@example.com');
  const as = (verb, input) => getAction(verb).run({ ...w.deps, actor: guest.userId }, { workspaceId: w.wid, idempotencyKey: key(verb), ...input });
  assert.equal(as('exchange_rate_correct', { rateId: id, rate: '0.94' }).error, 'permission_denied');
  assert.equal(as('closing_assign', { period: '2026-01', stepId: 'bank', assigneeUserId: guest.userId }).error, 'permission_denied');
  assert.deepEqual([Number(rateOf(w, id).rate), rows(w, 'closing_assignment')], [0.93, 0]);
});

test('every column that stamps a rate is judged: no table can carry a rate this verb would change under it', () => {
  const w = world();
  const found = [];
  for (const { name } of w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const cols = w.db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
    for (const c of cols) if (/fx.*rate$/.test(c)) found.push([name, c, cols.includes('workspace_id')]);
  }
  const known = new Set([...RATE_STAMPS.map((s) => `${s.table}.${s.rate}`), ...RATE_STAMP_EXEMPT]);
  assert.deepEqual(found.map(([t, c]) => `${t}.${c}`).filter((n) => !known.has(n)), [], 'add it to RATE_STAMPS, or to the exempt list with its reason');
  assert.equal(found.length, known.size, 'and none is named that is not there');
  // Each one bites: a row with this rate refuses, a row of another book does not.
  const id = typed(w, '0.9300');
  const { rate } = rateOf(w, id);
  const other = w.second();
  w.db.pragma('foreign_keys = OFF');
  w.db.pragma('ignore_check_constraints = ON');
  for (const s of RATE_STAMPS) {
    const info = w.db.prepare(`PRAGMA table_info("${s.table}")`).all();
    const row = (wid) => Object.fromEntries(info.filter((c) => c.notnull || c.pk || c.name === s.rate || c.name === s.currency).map((c) => [c.name, c.name === 'workspace_id' ? wid : c.name === s.rate ? rate : c.name === s.currency ? 'EUR' : c.type.includes('INT') ? 1 : `x-${wid}`]));
    const put = (wid) => {
      const r = row(wid);
      w.db.prepare(`INSERT INTO "${s.table}" (${Object.keys(r).map((k) => `"${k}"`).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
    };
    w.db.exec('SAVEPOINT probe');
    put(other.wid);
    const theirs = w.call('exchange_rate_correct', { rateId: id, rate: '0.9300', idempotencyKey: key('same') });
    assert.equal(theirs.ok, true, s.table);
    w.db.exec('SAVEPOINT inner');
    assert.equal(w.refuse('exchange_rate_correct', { rateId: id, rate: '0.9400' }).ok, true, `${s.table}: another book's row is no use of this rate`);
    w.db.exec('ROLLBACK TO inner');
    put(w.wid);
    const res = w.refuse('exchange_rate_correct', { rateId: id, rate: '0.9400' });
    assert.deepEqual([res.error, res.usedBy], ['rate_in_use', s.table]);
    w.db.exec('ROLLBACK TO probe');
    w.db.exec('RELEASE probe');
  }
});

test('an imported rate, a locked day, a bad figure and a foreign book are refused; one key acts once', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const imported = typed(w, '0.9300', '2026-01-30', 'rate_api');
  assert.equal(w.refuse('exchange_rate_correct', { rateId: imported, rate: '0.9' }).error, 'rate_not_manual');
  const id = typed(w, '0.9300');
  for (const rate of ['', '0', '-1', 'abc', undefined, 0.93]) assert.equal(w.refuse('exchange_rate_correct', { rateId: id, rate }).ok, false, String(rate));
  assert.equal(w.second().refuse('exchange_rate_correct', { rateId: id, rate: '0.9' }).error, 'not_found');
  const input = { rateId: id, rate: null, idempotencyKey: 'rate-once' };
  const first = must(w.call('exchange_rate_correct', input), 'withdraw');
  assert.deepEqual(w.call('exchange_rate_correct', input), first);
  assert.equal(rows(w, 'exchange_rate_change'), 1);
  const locked = typed(w, '0.9300');
  for (const kind of ['soft', 'hard']) {
    w.write('lock_period', { period: '2026-01', kind });
    assert.equal(w.refuse('exchange_rate_correct', { rateId: locked, rate: '0.94' }).error, 'period_locked', kind);
  }
  assert.equal(Number(rateOf(w, locked).rate), 0.93);
});

// --- drafts that change --------------------------------------------------------------------------

const accrual = (w, extra = {}) => w.write('accrual_create', { kind: 'accrued_expense', periodEnd: '2026-01-31', amountMinor: 80_000, contraAccount: w.accId('6500'), description: 'Beispielrechnung folgt', ...extra }).accrual;
const provision = (w, extra = {}) => w.write('provision_create', { reason: 'garantie', periodEnd: '2026-01-31', amountMinor: 30_000, provisionAccount: '2330', expenseAccount: '6800', description: 'Beispiel Garantie', ...extra }).provision;

test('an accrual draft changes field by field, books nothing, and posts as it last read', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const { id } = accrual(w);
  const res = w.write('accrual_update', { accrualId: id, amountMinor: 81_000 });
  assert.deepEqual([res.accrual.amountMinor, res.accrual.description, res.accrual.status], [81_000, 'Beispielrechnung folgt', 'draft']);
  w.write('accrual_update', { accrualId: id, periodEnd: '2026-02-28' });
  assert.equal(must(w.call('accrual_get', { accrualId: id }), 'get').accrual.reversalDate, '2026-03-01', 'the reversal follows the period end');
  // The other side of the balance sheet takes the kind's own account; the P&L account must fit the kind.
  assert.equal(w.refuse('accrual_update', { accrualId: id, kind: 'accrued_income' }).error, 'invalid_account');
  const turned = w.write('accrual_update', { accrualId: id, kind: 'accrued_income', contraAccount: '3000' }).accrual;
  assert.deepEqual([turned.balanceAccountNumber, turned.contraAccountNumber], ['1300', '3000']);
  assert.equal(rows(w, 'journal_entry'), 0);
  w.write('accrual_post', { accrualId: id });
  const lines = w.db.prepare('SELECT debit_minor + credit_minor AS n FROM journal_line').all();
  assert.deepEqual([lines.length, ...new Set(lines.map((l) => l.n))], [4, 81_000]);
});

test('a chosen balance account survives a change of the amount', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  w.write('create_account', { number: '2310', name: 'Beispielabgrenzung', type: 'liability' });
  const { id } = accrual(w, { balanceAccount: '2310' });
  assert.equal(w.write('accrual_update', { accrualId: id, amountMinor: 81_000 }).accrual.balanceAccountNumber, '2310');
});

test('what is posted, reversed or discarded is never changed, for accruals and provisions', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  for (const [make, idField, post, reverse, discard, update] of [
    [accrual, 'accrualId', 'accrual_post', 'accrual_reverse', 'accrual_discard', 'accrual_update'],
    [provision, 'provisionId', 'provision_post', 'provision_reverse', 'provision_discard', 'provision_update'],
  ]) {
    const { id } = make(w);
    w.write(post, { [idField]: id });
    const frozen = () => [table(w, 'accrual'), table(w, 'provision'), table(w, 'journal_entry'), table(w, 'journal_line')];
    const before = frozen();
    assert.equal(w.refuse(update, { [idField]: id, amountMinor: 1 }).error, 'already_posted');
    assert.deepEqual(frozen(), before);
    w.write(reverse, { [idField]: id });
    assert.equal(w.refuse(update, { [idField]: id, amountMinor: 1 }).error, 'already_posted');
    const gone = make(w).id;
    w.write(discard, { [idField]: gone });
    assert.equal(w.refuse(update, { [idField]: gone, amountMinor: 1 }).error, 'draft_discarded');
  }
});

test('a change is judged as the create is, once per key, inside its own book', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  const a = accrual(w).id;
  const p = provision(w).id;
  const no = (verb, input, error) => assert.equal(w.refuse(verb, input).error, error, JSON.stringify(input));
  no('accrual_update', { accrualId: a }, 'invalid_input');
  no('accrual_update', { accrualId: a, amountMinor: 0 }, 'invalid_amount');
  no('accrual_update', { accrualId: a, description: '' }, 'invalid_input');
  no('accrual_update', { accrualId: a, periodEnd: '2026-02-30' }, 'invalid_input');
  no('accrual_update', { accrualId: a, contraAccount: '1020' }, 'invalid_account');
  no('accrual_update', { accrualId: a, sourceRef: 'asset_transaction:x' }, 'reserved_source_ref');
  no('provision_update', { provisionId: p, amountMinor: -1 }, 'invalid_amount');
  no('provision_update', { provisionId: p, provisionAccount: '1020' }, 'invalid_account');
  no('provision_update', { provisionId: p, reason: 'sonstige', description: 'kurz' }, 'invalid_input');
  const other = w.second();
  assert.equal(other.refuse('accrual_update', { accrualId: a, amountMinor: 1 }).error, 'not_found');
  assert.equal(other.refuse('provision_update', { provisionId: p, amountMinor: 1 }).error, 'not_found');
  const input = { provisionId: p, amountMinor: 31_000, idempotencyKey: 'prov-once' };
  const first = must(w.call('provision_update', input), 'update');
  w.write('provision_update', { provisionId: p, amountMinor: 32_000 });
  assert.deepEqual(w.call('provision_update', input), first, 'a replay answers and does not write its old figure again');
  assert.equal(must(w.call('provision_get', { provisionId: p }), 'get').provision.amountMinor, 32_000);
});
