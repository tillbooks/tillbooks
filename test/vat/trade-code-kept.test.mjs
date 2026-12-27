/**
 * A05 US-A05.11 (V6): the official code of a Tätigkeit stays until a person removes it. The file for the ESTV is refused without it,
 * so a save that does not name it must not lose it. Driven through the registry, invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixedClock } from '../../dist/core/clock.js';

let n = 0;
const key = () => `tck-${(n += 1)}`;
const BERATUNG = { activityId: 'beratung', name: 'Beratung', rateBp: 620, accounts: ['3200'] };
const VERKAUF = { activityId: 'verkauf', name: 'Verkauf', rateBp: 620, accounts: ['3000'] };

function book(deps = freshDeps()) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-05-20T09:00:00.000Z');
  const { workspaceId } = mintWorkspace(deps, 'Branchencode Muster AG', key());
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const save = (saldoActivities, more = {}) => run('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoActivities, ...more });
  const codes = () => Object.fromEntries(run('vat_config').config.saldoActivities.map((a) => [a.activityId, a.activityCode]));
  assert.equal(save([{ ...BERATUNG, activityCode: '00123' }, VERKAUF]).ok, true);
  return { deps, run, save, codes };
}

test('US-A05.11: a save that does not name the code keeps it, and gives none to a Tätigkeit without one', () => {
  const b = book();
  assert.equal(b.save([BERATUNG, { ...VERKAUF, name: 'Ladenverkauf' }]).ok, true);
  assert.deepEqual(b.codes(), { beratung: '00123', verkauf: null });
  // A new Tätigkeit takes no code from another one, and one that comes back later has to say its own again.
  assert.equal(b.save([{ ...BERATUNG, activityId: 'neu' }]).ok, true);
  assert.deepEqual(b.codes(), { neu: null });
});

test('US-A05.11: another code replaces it, null removes it, a wrong one is refused and changes nothing', () => {
  const b = book();
  assert.equal(b.save([{ ...BERATUNG, activityCode: '00456' }, VERKAUF]).ok, true);
  assert.deepEqual(b.codes(), { beratung: '00456', verkauf: null });
  assert.equal(b.save([{ ...BERATUNG, activityCode: '4711' }, VERKAUF]).error, 'invalid_saldo_activity');
  assert.deepEqual(b.codes(), { beratung: '00456', verkauf: null });
  assert.equal(b.save([{ ...BERATUNG, activityCode: null }, VERKAUF]).ok, true);
  assert.deepEqual(b.codes(), { beratung: null, verkauf: null });
});

test('US-A05.11: a new approval carries the code on, and the one before keeps its own', () => {
  const b = book();
  assert.equal(b.save([{ ...BERATUNG, rateBp: 530 }], { saldoRates: [{ rateBp: 530 }], saldoGrant: { validFrom: '2026-07-01' } }).ok, true);
  assert.deepEqual(b.codes(), { beratung: '00123' });
  const rows = b.deps.store.db.prepare('SELECT valid_from AS f, activity_id AS a, activity_code AS c FROM vat_saldo_activity ORDER BY valid_from, position, activity_id').all().map((r) => [r.f.slice(0, 4), r.a, r.c]);
  assert.deepEqual(rows.filter((r) => r[1] === 'beratung').map((r) => r[2]), ['00123', '00123']);
});

test('US-A05.11: a code never crosses into another company with the same Tätigkeit (§H-TENANT)', () => {
  const deps = freshDeps();
  const a = book(deps);
  const b = book(deps);
  assert.equal(a.save([{ ...BERATUNG, activityCode: null }, VERKAUF]).ok, true);
  assert.equal(a.save([BERATUNG, VERKAUF]).ok, true);
  assert.deepEqual([a.codes().beratung, b.codes().beratung], [null, '00123']);
});
