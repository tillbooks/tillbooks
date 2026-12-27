/**
 * A05 US-A05.8 (`vat-unregistered`): a method and «not registered» are not saved together, and a book that holds the pair asks.
 * What must hold: no period is ever hidden for the flag, a book that says nothing keeps every deadline, and `accept` is the TILL
 * of before. Driven through the registry, invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixedClock } from '../../dist/core/clock.js';

const KEY = 'vat.method_without_registration';
const Q = ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4'];
let n = 0;
const key = () => `mwr-${(n += 1)}`;

function book(deps = freshDeps()) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-05-20T09:00:00.000Z');
  const { workspaceId } = mintWorkspace(deps, 'Ohne Eintrag AG', key());
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const must = (name, input) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const row = () => ({ ...deps.store.db.prepare('SELECT vat_method, vat_accounting, vat_registered FROM workspace WHERE id = ?').get(workspaceId) });
  const eras = () => deps.store.db.prepare('SELECT COUNT(*) AS c FROM vat_method_era WHERE workspace_id = ?').get(workspaceId).c;
  return { deps, workspaceId, run, must, row, eras, open: () => must('vat_config').config.registrationOpen };
}
const configure = (method, registered, more = {}) => ({ method, timing: 'soll', registered, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}), ...more });

test('US-A05.8: a method with registered: false is refused, names both ways out and writes nothing', () => {
  for (const method of ['effektiv', 'saldo']) {
    const b = book();
    const before = b.row();
    const r = b.run('vat_configure', configure(method, false));
    assert.deepEqual([r.ok, r.error, r.method, r.setting], [false, 'vat_method_without_registration', method, KEY]);
    assert.match(r.hint, /method: 'none'.*registered: true/s);
    // Dated, it is the same contradiction, and no era is closed on the way.
    assert.equal(b.run('vat_configure', configure(method, false, { methodChange: { validFrom: '2027-01-01' } })).error, 'vat_method_without_registration');
    assert.deepEqual([b.row(), b.eras()], [before, 0]);
  }
});

test('US-A05.8: not registered is the method none, which has no period; registered keeps its periods and asks nothing', () => {
  const none = book();
  none.must('vat_configure', configure('none', false));
  assert.equal(none.run('vat_periods', { year: '2026' }).error, 'needs_vat_config');
  assert.equal(none.open(), undefined);
  const b = book();
  b.must('vat_configure', configure('effektiv', true));
  const listed = b.must('vat_periods', { year: '2026' });
  assert.deepEqual(listed.periods.map((p) => p.label), Q);
  assert.deepEqual([listed.registrationOpen, b.open()], [undefined, undefined]);
});

test('US-A05.8: a book where only the method was set keeps every period and says that the question is open', () => {
  for (const vatMethod of ['effektiv', 'saldo']) {
    const b = book();
    assert.equal(b.must('set_vat_method', { vatMethod, vatAccounting: 'soll' }).registrationOpen, true);
    const listed = b.must('vat_periods', { year: '2026' });
    assert.deepEqual(listed.periods.map((p) => p.label), vatMethod === 'saldo' ? ['2026-H1', '2026-H2'] : Q);
    assert.deepEqual([listed.registrationOpen, b.open()], [true, true]);
  }
  // Each answer closes it.
  const yes = book();
  yes.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  yes.must('vat_configure', configure('effektiv', true));
  assert.deepEqual([yes.open(), yes.must('vat_periods', { year: '2026' }).periods.length], [undefined, 4]);
  assert.equal(yes.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).registrationOpen, undefined);
  const no = book();
  no.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  no.must('vat_configure', configure('none', false));
  assert.deepEqual([no.open(), no.run('vat_periods', { year: '2026' }).error], [undefined, 'needs_vat_config']);
});

test('US-A05.8: a company that left files its last periods and has none after', () => {
  const b = book();
  b.must('vat_configure', configure('effektiv', true));
  b.must('vat_configure', configure('none', false, { methodChange: { validFrom: '2027-01-01' } }));
  assert.deepEqual(b.must('vat_periods', { year: '2026' }).periods.map((p) => p.label), Q);
  assert.equal(b.run('vat_periods', { year: '2027' }).error, 'needs_vat_config');
  assert.equal(b.open(), undefined);
});

test('US-A05.8: `accept` is the TILL of before, and each company has its own answer', () => {
  const deps = freshDeps();
  const a = book(deps);
  const other = book(deps);
  a.must('settings_set', { key: KEY, value: 'accept' });
  const set = a.must('vat_configure', configure('effektiv', false));
  assert.deepEqual([set.config.method, set.config.registered, set.config.registrationOpen], ['effektiv', false, undefined]);
  const listed = a.must('vat_periods', { year: '2026' });
  assert.deepEqual([listed.periods.map((p) => p.label), listed.registrationOpen], [Q, undefined]);
  assert.equal(other.run('vat_configure', configure('effektiv', false)).error, 'vat_method_without_registration');
  // Back to the default, the pair that stands is not touched, only asked about.
  a.must('settings_set', { key: KEY, value: 'refuse' });
  assert.deepEqual([a.must('vat_periods', { year: '2026' }).periods.length, a.open()], [4, true]);
  assert.equal(other.open(), undefined);
});

test('US-A05.8: a write that was accepted before replays its answer under the default', () => {
  const b = book();
  b.must('settings_set', { key: KEY, value: 'accept' });
  const input = { ...configure('effektiv', false), idempotencyKey: 'mwr-replay' };
  const first = b.must('vat_configure', input);
  b.must('settings_set', { key: KEY, value: 'refuse' });
  assert.deepEqual(b.must('vat_configure', input), first);
});

test('US-A05.8: the agent cannot switch the question off', () => {
  const b = book();
  b.deps.actor = 'agent';
  const r = b.run('settings_set', { key: KEY, value: 'accept' });
  assert.notEqual(r.applied, true, JSON.stringify(r));
  b.deps.actor = 'studio';
  assert.equal(b.run('vat_configure', configure('effektiv', false)).error, 'vat_method_without_registration');
});
