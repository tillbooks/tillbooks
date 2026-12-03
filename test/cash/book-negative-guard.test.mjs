// @ts-nocheck
// D243 R01 ka-book-negative, every door: under cash.negative_balance=refuse no posting may make a Kasse close below
// zero, whichever verb posts it; under warn (default) the general doors post as before. SYNTHETIC DATA ONLY ("Beispiel
// Bäckerei", invented amounts).

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { postingGuardNames } from '../../dist/core/ledger/postingGuards.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(key = 'b') {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, 'Beispiel Bäckerei', key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const set = (value) => assert.equal(call('settings_set', { key: 'cash.negative_balance', value, idempotencyKey: `neg-${value}` }).ok, true);
  const entry = (date, debit, credit, minor, key) =>
    call('post_entry', { date, description: 'Test', source: 'manual', lines: [{ account: accId(debit), debit: minor }, { account: accId(credit), credit: minor }], idempotencyKey: key });
  const posted = () => deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").get(workspaceId).n;
  return { deps, workspaceId, accId, call, set, entry, posted };
}

test('the guard is registered beside the closed-day guard', () => {
  assert.ok(postingGuardNames().includes('cash_negative_balance'));
  assert.ok(postingGuardNames().includes('cash_day_close'));
});

test('warn (default): a plain journal entry that overdraws the Kasse still posts (the cash verbs warn)', () => {
  const t = world();
  assert.equal(t.entry('2026-03-02', '1000', '1020', 10_000, 'in').ok, true);
  const r = t.entry('2026-03-03', '6500', '1000', 15_000, 'out');
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('refuse: a plain journal entry that overdraws the Kasse is refused and writes nothing; one that fits posts', () => {
  const t = world();
  t.set('refuse');
  assert.equal(t.entry('2026-03-02', '1000', '1020', 10_000, 'in').ok, true);
  const before = t.posted();
  const r = t.entry('2026-03-03', '6500', '1000', 15_000, 'out');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'cash_would_go_negative');
  assert.equal(r.balanceMinor, -5_000);
  assert.equal(t.posted(), before, 'nothing posted');
  assert.equal(t.entry('2026-03-03', '6500', '1000', 10_000, 'fits').ok, true, 'down to exactly zero is allowed');
});

test('refuse: an entry dated BEFORE a later outflow is refused when that later day would close negative', () => {
  const t = world();
  t.set('refuse');
  assert.equal(t.entry('2026-03-01', '1000', '1020', 10_000, 'in').ok, true);
  assert.equal(t.entry('2026-03-10', '6500', '1000', 8_000, 'late').ok, true);
  const r = t.entry('2026-03-05', '6500', '1000', 5_000, 'early');
  assert.equal(r.error, 'cash_would_go_negative');
  assert.equal(r.date, '2026-03-10');
});

test('refuse: a reversal always books, an entry moving cash IN is never refused, another workspace is never read', () => {
  const t = world();
  t.set('refuse');
  const income = t.entry('2026-03-02', '1000', '3200', 10_000, 'in');
  assert.equal(t.entry('2026-03-03', '6500', '1000', 10_000, 'spend').ok, true);
  const rev = t.call('reverse_entry', { entryId: income.entryId, date: '2026-03-04', reason: 'Falsch erfasst', idempotencyKey: 'rev' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(t.entry('2026-03-05', '1000', '1020', 1_000, 'in2').ok, true);

  // A second workspace with a full Kasse does not lend this one its cash.
  const other = mintWorkspace(t.deps, 'Beispiel Nachbar', 'n');
  const fund = getAction('post_entry').run(t.deps, { workspaceId: other.workspaceId, date: '2026-03-01', description: 'x', source: 'manual', lines: [{ account: other.accId('1000'), debit: 1_000_000 }, { account: other.accId('1020'), credit: 1_000_000 }], idempotencyKey: 'of' });
  assert.equal(fund.ok, true);
  assert.equal(t.entry('2026-03-06', '6500', '1000', 50_000, 'big').error, 'cash_would_go_negative');
});
