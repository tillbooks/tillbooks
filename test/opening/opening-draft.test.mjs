// @ts-nocheck
// A04 US-A04.9 and US-A04.10: the half-typed opening position, and the accounts it is typed on.
//
//   1. What was typed is kept as typed, unbalanced or not, and books nothing.
//   2. `check` is the post's own answer, for a draft the book would take and for every kind it would not.
//   3. Two people: an older version never writes over a newer one, and never deletes it.
//   4. The booking ends the draft it came from, and no other.
//   5. The setting decides which accounts are offered, never which are booked.
//   6. §H-TENANT on every read and write.
//
// Synthetic data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const YEAR_START = '2026-01-01';
const MID_YEAR = '2026-07-01';

function fixture(deps = freshDeps(), seed = 'ws', name = 'Muster Holz GmbH') {
  const { workspaceId, accId } = mintWorkspace(deps, name, seed);
  let n = 0;
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const write = (verb, input = {}) => call(verb, { idempotencyKey: `${seed}-${(n += 1)}`, ...input });
  const must = (verb, input = {}) => {
    const r = write(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const as = (actor) => (verb, input = {}) => getAction(verb).run({ ...deps, actor }, { workspaceId, idempotencyKey: `${seed}-${(n += 1)}`, ...input });
  /** Save, and read back what the next person would see. */
  const save = (input) => {
    must('save_opening_draft', input);
    return call('get_opening_draft').draft;
  };
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE workspace_id = ?`).get(workspaceId).c;
  return { deps, workspaceId, accId, call, write, must, save, as, count };
}

/** 1 July: bank 9'000, capital 5'000, sales 10'000, rent 6'000. */
const HALF_YEAR = [
  { account: '1020', debitMinor: 900000 },
  { account: '2800', creditMinor: 500000 },
  { account: '3000', creditMinor: 1000000 },
  { account: '6000', debitMinor: 600000 },
];
const BALANCE = [
  { account: '1020', debitMinor: 900000 },
  { account: '2800', creditMinor: 900000 },
];

const typed = (draft) => draft.lines.map((l) => [l.number, l.debitMinor, l.creditMinor]);

test('a half-typed set is kept as typed, an empty row included, and books nothing', () => {
  const fx = fixture();
  assert.equal(fx.call('get_opening_draft').draft, null);
  const saved = fx.must('save_opening_draft', { asOf: MID_YEAR, lines: [HALF_YEAR[0], { account: '1100' }, HALF_YEAR[2]], reference: 'Saldenliste 30.06.2026' });
  const { draft } = fx.call('get_opening_draft');
  const { ok, lineCount, ...answered } = saved;
  assert.equal(lineCount, 3);
  assert.deepEqual({ ...draft, ...answered }, draft, 'the save answers what the read says');
  assert.deepEqual(typed(draft), [['1020', 900000, 0], ['1100', 0, 0], ['3000', 0, 1000000]]);
  assert.equal(draft.differenceMinor, -100000);
  assert.equal(draft.resultMinor, 1000000);
  assert.equal(draft.reference, 'Saldenliste 30.06.2026');
  assert.equal(draft.year, '2026');
  assert.equal(fx.count('journal_entry'), 0);
  assert.equal(fx.call('get_opening_balances', { year: '2026' }).source, 'none');
});

test('check is the answer of the post itself', () => {
  const cases = [
    [{ asOf: MID_YEAR, lines: HALF_YEAR }, null],
    [{ asOf: MID_YEAR, lines: HALF_YEAR.slice(0, 3) }, 'unbalanced'],
    [{ asOf: MID_YEAR, lines: HALF_YEAR.slice(0, 3), differenceAccount: '2970' }, null],
    [{ asOf: YEAR_START, lines: HALF_YEAR }, 'opening_carries_result'],
    [{ asOf: YEAR_START, lines: BALANCE }, null],
  ];
  for (const [input, error] of cases) {
    const fx = fixture();
    const draft = fx.save(input);
    assert.equal(draft.check.bookable, error === null, JSON.stringify(draft.check));
    const posted = fx.write('set_opening_balances', input);
    assert.equal(posted.ok, error === null);
    if (error !== null) {
      assert.equal(draft.check.refusal.error, error);
      assert.deepEqual(draft.check.refusal, posted);
    }
  }
});

test('the preview and the draft name the same result of the year so far', () => {
  const fx = fixture();
  const preview = fx.call('preview_opening_balances', { asOf: MID_YEAR, lines: HALF_YEAR });
  assert.equal(preview.resultMinor, 400000);
  assert.equal(fx.save({ asOf: MID_YEAR, lines: HALF_YEAR }).resultMinor, 400000);
  // A difference booked to an expense account is no result the person typed.
  const plugged = fx.call('preview_opening_balances', { asOf: MID_YEAR, lines: HALF_YEAR.slice(0, 3), differenceAccount: '6000' });
  assert.equal(plugged.resultMinor, 1000000);
});

test('only what cannot be stored honestly refuses a save, and a refusal leaves the old draft', () => {
  const fx = fixture();
  const first = fx.save({ asOf: MID_YEAR, lines: BALANCE });
  const bad = [
    [[], 'invalid_input'],
    [[{ account: '1' }], 'unknown_account'],
    [[{ account: '1020', debitMinor: 1 }, { account: fx.accId('1020'), debitMinor: 1 }], 'duplicate_account'],
    [[{ account: '1020', debitMinor: 1.5 }], 'invalid_line'],
    [[{ account: '1020', debitMinor: -1 }], 'invalid_line'],
    [[{ account: '1020', debitMinor: 1, creditMinor: 1 }], 'invalid_line'],
    [[null], 'invalid_line'],
  ];
  for (const [lines, error] of bad) assert.equal(fx.write('save_opening_draft', { lines, draftVersion: first.draftVersion }).error, error, JSON.stringify(lines));
  assert.equal(fx.write('save_opening_draft', { asOf: '2026-02-30', lines: BALANCE }).error, 'invalid_input');
  assert.equal(fx.write('save_opening_draft', { lines: BALANCE, differenceAccount: '1' }).error, 'unknown_account');
  assert.deepEqual(fx.call('get_opening_draft').draft, first);
});

test('a save replaces the draft whole, keeps its day when none is given, and one workspace never has two', () => {
  const fx = fixture();
  const one = fx.save({ asOf: MID_YEAR, lines: HALF_YEAR, reference: 'A', differenceAccount: '2970' });
  const two = fx.save({ lines: BALANCE, draftVersion: one.draftVersion });
  assert.equal(two.asOf, MID_YEAR);
  assert.deepEqual([two.reference, two.differenceAccountId], [null, null]);
  assert.deepEqual(typed(two), [['1020', 900000, 0], ['2800', 0, 900000]]);
  fx.must('save_opening_draft', { asOf: '2025-12-31', lines: BALANCE, draftVersion: two.draftVersion });
  assert.equal(fx.count('opening_draft'), 1);
});

test('two people: an older version is refused, a missing one only where somebody else saved last or the company asks', () => {
  const fx = fixture();
  const colleague = fx.as('user_colleague');
  const one = fx.save({ lines: BALANCE });
  assert.equal(fx.write('save_opening_draft', { lines: BALANCE }).ok, true, 'their own draft needs no version');
  const stale = colleague('save_opening_draft', { lines: HALF_YEAR, draftVersion: one.draftVersion });
  const now = fx.call('get_opening_draft').draft;
  assert.equal(stale.error, 'draft_changed');
  assert.deepEqual([stale.reason, stale.draftVersion], ['other_version', now.draftVersion]);
  const blind = colleague('save_opening_draft', { lines: HALF_YEAR });
  assert.deepEqual([blind.error, blind.reason], ['draft_changed', 'version_missing']);
  assert.equal(colleague('delete_opening_draft', { draftVersion: one.draftVersion }).error, 'draft_changed');
  assert.deepEqual(fx.call('get_opening_draft').draft, now);
  fx.must('settings_set', { key: 'ledger.draft_check', value: 'always' });
  assert.equal(fx.write('save_opening_draft', { lines: BALANCE }).reason, 'version_missing');
  assert.equal(colleague('save_opening_draft', { lines: HALF_YEAR, asOf: MID_YEAR, draftVersion: now.draftVersion }).ok, true);
});

test('a deleted draft is gone, and its version never answers for a new one', () => {
  const fx = fixture();
  const one = fx.save({ lines: BALANCE });
  fx.must('delete_opening_draft', { draftVersion: one.draftVersion });
  assert.equal(fx.call('get_opening_draft').draft, null);
  assert.equal(fx.write('delete_opening_draft', { draftVersion: one.draftVersion }).error, 'not_found');
  assert.equal(fx.write('save_opening_draft', { lines: BALANCE, draftVersion: one.draftVersion }).error, 'not_found', 'a page left open brings nothing back');
  const two = fx.save({ lines: BALANCE });
  assert.notEqual(two.draftVersion, one.draftVersion);
  assert.equal(fx.write('delete_opening_draft', { draftVersion: one.draftVersion }).error, 'draft_changed');
});

test('a retry under the same key answers the same and saves once; a refusal burns no key', () => {
  const fx = fixture();
  const input = { lines: BALANCE, idempotencyKey: 'once' };
  const first = fx.call('save_opening_draft', input);
  assert.deepEqual(fx.call('save_opening_draft', input), first);
  assert.equal(fx.deps.store.db.prepare('SELECT revision FROM opening_draft').get().revision, 1);
  const refused = { lines: BALANCE, draftVersion: 'nothing', idempotencyKey: 'again' };
  assert.equal(fx.call('save_opening_draft', refused).error, 'draft_changed');
  assert.equal(fx.call('save_opening_draft', { ...refused, draftVersion: first.draftVersion }).ok, true);
});

test('booking what the draft says ends it, the empty row and the difference account included', () => {
  const fx = fixture();
  fx.must('save_opening_draft', { asOf: MID_YEAR, lines: [...HALF_YEAR.slice(0, 3), { account: '1100' }] });
  fx.must('set_opening_balances', { asOf: MID_YEAR, lines: HALF_YEAR.slice(0, 3), differenceAccount: '2970', reference: 'Saldenliste' });
  assert.equal(fx.count('opening_draft'), 0);
});

test('a draft that says something else stays, and says that the opening stands', () => {
  const others = [
    { asOf: YEAR_START, lines: BALANCE },
    { asOf: MID_YEAR, lines: HALF_YEAR.slice(0, 3) },
    // The same figures of another day are another opening.
    { asOf: '2026-05-31', lines: HALF_YEAR },
    { asOf: MID_YEAR, lines: BALANCE },
    { asOf: MID_YEAR, lines: [{ account: '1020', debitMinor: 900001 }, ...HALF_YEAR.slice(1)] },
    { asOf: MID_YEAR, lines: [{ account: '1000', debitMinor: 900000 }, ...HALF_YEAR.slice(1)] },
    { asOf: MID_YEAR, lines: HALF_YEAR, reference: 'nur im Entwurf' },
    { asOf: MID_YEAR, lines: HALF_YEAR, description: 'nur im Entwurf' },
  ];
  for (const draft of others) {
    const fx = fixture();
    fx.must('save_opening_draft', draft);
    fx.must('set_opening_balances', { asOf: MID_YEAR, lines: HALF_YEAR });
    assert.equal(fx.call('get_opening_draft').draft?.check.refusal.error, 'opening_balance_already_set', JSON.stringify(draft));
  }
});

test('a refused booking leaves the draft', () => {
  const fx = fixture();
  const draft = fx.save({ asOf: YEAR_START, lines: BALANCE });
  fx.must('lock_period', { period: '2026-01', kind: 'hard' });
  assert.equal(fx.write('set_opening_balances', { asOf: YEAR_START, lines: BALANCE }).error, 'period_locked');
  assert.equal(fx.call('get_opening_draft').draft.draftVersion, draft.draftVersion);
});

test('the accounts offered follow the day, or the setting, and never hide a figure', () => {
  const fx = fixture();
  const offered = (input) => {
    const r = fx.call('get_opening_draft', input);
    return [r.accountsListed, r.accounts.some((a) => a.type === 'income' || a.type === 'expense'), r.accounts.some((a) => a.number === '1020')];
  };
  assert.deepEqual(offered({}), ['balance_sheet', false, true]);
  assert.deepEqual(offered({ asOf: MID_YEAR }), ['all', true, true]);
  assert.deepEqual(offered({ asOf: '2025-12-31' }), ['all', true, true]);
  fx.must('settings_set', { key: 'ledger.opening_accounts_listed', value: 'balance_sheet' });
  assert.deepEqual(offered({ asOf: MID_YEAR }), ['balance_sheet', false, true]);
  // Typed before the setting moved: still in sight.
  fx.must('save_opening_draft', { asOf: MID_YEAR, lines: [...HALF_YEAR, { account: '6500' }] });
  const shown = fx.call('get_opening_draft').accounts.filter((a) => a.type === 'income' || a.type === 'expense').map((a) => a.number);
  assert.deepEqual(shown, ['3000', '6000']);
  fx.must('settings_set', { key: 'ledger.opening_accounts_listed', value: 'all' });
  assert.deepEqual(offered({ asOf: YEAR_START }), ['all', true, true]);
  // The setting moves what is offered; the booking of a mid-year set is the same under every value.
  fx.must('settings_set', { key: 'ledger.opening_accounts_listed', value: 'balance_sheet' });
  fx.must('set_opening_balances', { asOf: MID_YEAR, lines: HALF_YEAR });
});

test('the first day follows the business year of the company', () => {
  const fx = fixture();
  fx.deps.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(fx.workspaceId);
  assert.equal(fx.call('get_opening_draft', { asOf: MID_YEAR }).accountsListed, 'balance_sheet');
  assert.equal(fx.call('get_opening_draft', { asOf: YEAR_START }).accountsListed, 'all');
});

test('an account the draft names cannot be deleted from under it, as a line or as the account for the difference', () => {
  const fx = fixture();
  const [line, plug] = ['1098', '1099'].map((number) => fx.must('create_account', { number, name: `Klärung ${number}`, type: 'asset' }).accountId);
  const draft = fx.save({ asOf: YEAR_START, lines: [{ account: '1098', debitMinor: 5 }], differenceAccount: '1099' });
  for (const accountId of [line, plug]) assert.equal(fx.write('delete_account', { accountId }).error, 'account_in_use');
  fx.must('delete_opening_draft', { draftVersion: draft.draftVersion });
  for (const accountId of [line, plug]) fx.must('delete_account', { accountId });
});

test('INVARIANT: a neighbour in the same store sees, writes over and ends nothing of this draft', () => {
  const deps = freshDeps();
  const other = fixture(deps, 'aa', 'Nachbar GmbH');
  const fx = fixture(deps, 'bb');
  const theirs = other.save({ asOf: YEAR_START, lines: BALANCE });
  assert.equal(fx.call('get_opening_draft').draft, null);
  assert.equal(fx.write('delete_opening_draft', { draftVersion: theirs.draftVersion }).error, 'not_found');
  assert.equal(fx.write('save_opening_draft', { lines: [{ account: other.accId('1020'), debitMinor: 1 }] }).error, 'unknown_account');
  const first = fx.save({ asOf: YEAR_START, lines: BALANCE });
  fx.must('delete_opening_draft', { draftVersion: first.draftVersion });
  assert.deepEqual(other.call('get_opening_draft').draft, theirs, 'deleting mine leaves theirs');
  const mine = fx.save({ asOf: YEAR_START, lines: BALANCE });
  assert.equal(fx.write('delete_opening_draft', { draftVersion: theirs.draftVersion }).error, 'draft_changed');
  fx.must('set_opening_balances', { asOf: YEAR_START, lines: BALANCE });
  assert.equal(fx.count('opening_draft'), 0);
  assert.deepEqual(other.call('get_opening_draft').draft, theirs);
  assert.notEqual(mine.draftVersion, theirs.draftVersion);
});
