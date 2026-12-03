/**
 * Beta audit A1, D257 item 2 (owner, 30.11.2026): a new book pre-selects "Nicht MWST-pflichtig", and the
 * fix must keep a later start of the Steuerpflicht possible in the middle of a year.
 *
 * The law: MWSTG (SR 641.20) Art. 14 Abs. 1, the Steuerpflicht begins with the start of the business
 * activity, and Abs. 3, the exemption of a business under the turnover threshold ends when the threshold
 * is reached or foreseeably will be: neither is tied to a 01.01. The 01.01 rule of Art. 37 Abs. 4 and
 * Art. 39 Abs. 3 binds a CHANGE of method or Abrechnungsart, and `refuseMidYearChange`
 * (`src/core/vat/config.ts`) applies it only to a dated `methodChange`. The start of the liability is the
 * book's FIRST registration, sent undated, exactly as the Studio's `/vat` "MWST aktivieren" sends it.
 *
 * What this pins, on both ways a book can be "not liable" after the fix:
 *  - DECIDED: the person picked "Nicht MWST-pflichtig" and saved (`method: 'none'`, `registered: false`);
 *  - UNDECIDED: the person never touched the choice, so the profile saved no MWST answer at all.
 * Either book registers on 01.08.2026 (the undated first registration is accepted mid-year) and its
 * August sale is due in the Q3 return. TILL keeps no liability-start DATE: the registration applies to
 * every period, and the periods before the start are simply not filed. The Q1 figure below is zero
 * because the March turnover carries no tax code, not because of the start date.
 *
 * Synthetic workspaces in memory; no real data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-08-01T09:00:00.000Z';

function world({ decided }) {
  const deps = { store: new SqliteStore({ clock: fixedClock(AT) }), clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio' };
  const { workspaceId } = getAction('create_workspace').run(deps, { name: 'Neustart GmbH', idempotencyKey: 'ws' });
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  if (decided) {
    // The Firmenprofil's write for a picked "Nicht MWST-pflichtig" (CompanyProfile.tsx).
    const r = call('vat_configure', { method: 'none', timing: 'soll', registered: false, idempotencyKey: 'profile-vat-none' });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const accId = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  return { call, accId };
}

function post(w, key, date, lines) {
  const r = w.call('post_entry', { date, source: 'manual', idempotencyKey: key, lines });
  assert.equal(r.ok, true, `${key}: ${JSON.stringify(r)}`);
}

for (const decided of [true, false]) {
  const label = decided ? 'saved as not liable' : 'with no MWST answer saved';
  test(`A1: a book ${label} starts its Steuerpflicht on 01.08 (MWSTG Art. 14), mid-year`, () => {
    const w = world({ decided });
    const before = w.call('vat_config', {});
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.equal(before.config.registered, false, 'not registered before the start');

    // Turnover before the liability: no tax code, no MWST.
    post(w, 'march', '2026-03-10', [
      { account: w.accId('1100'), debit: 300000 },
      { account: w.accId('3200'), credit: 300000 },
    ]);

    // The start, as `/vat`'s "MWST aktivieren" sends it: undated, the book's first registration.
    const start = w.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vat-enable' });
    assert.equal(start.ok, true, `a mid-year start must be possible: ${JSON.stringify(start)}`);
    assert.equal(start.config.registered, true);
    assert.equal(start.config.method, 'effektiv');

    // The default code set came with it, and the first taxable sale books against it.
    post(w, 'august', '2026-08-15', [
      { account: w.accId('1100'), debit: 108100 },
      { account: w.accId('3200'), credit: 100000, taxCode: 'UST81', taxBase: 100000, taxAmount: 8100, supplyDate: '2026-08-15' },
      { account: w.accId('2200'), credit: 8100 },
    ]);

    const q3 = w.call('vat_return', { periodStart: '2026-07-01', periodEnd: '2026-09-30' });
    assert.equal(q3.ok !== false, true, JSON.stringify(q3));
    assert.equal(q3.totalTaxDueMinor, 8100, 'the August sale is due in the first return');

    const q1 = w.call('vat_return', { periodStart: '2026-01-01', periodEnd: '2026-03-31' });
    assert.equal(q1.ok !== false, true, JSON.stringify(q1));
    assert.equal(q1.totalTaxDueMinor, 0, 'turnover booked without a tax code before the start carries no MWST');
  });
}

test('A1: the start is the first registration, not a dated method change (Art. 37 Abs. 4 binds changes only)', () => {
  // Documents the seam the start relies on: a DATED change inside a year stays refused, so the Studio's
  // undated first registration is the one way in, and it is open (the test above).
  const w = world({ decided: true });
  const dated = w.call('vat_configure', {
    method: 'effektiv',
    timing: 'soll',
    registered: true,
    methodChange: { validFrom: '2026-08-01' },
    idempotencyKey: 'dated',
  });
  assert.equal(dated.ok, false);
  assert.equal(dated.error, 'vat_method_change_not_period_start');
});

test('A1: the setting vat.setup_preselect reads "none" by default (D257 item 2, D172)', () => {
  const w = world({ decided: false });
  const r = w.call('settings_get', { key: 'vat.setup_preselect' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.setting.value, 'none');
  assert.equal(r.setting.default, 'none');
  const effektiv = w.call('settings_set', { key: 'vat.setup_preselect', value: 'effektiv', idempotencyKey: 'pre' });
  assert.equal(effektiv.ok, true, JSON.stringify(effektiv));
  const saldo = w.call('settings_set', { key: 'vat.setup_preselect', value: 'saldo', idempotencyKey: 'pre-saldo' });
  assert.equal(saldo.ok, false, 'Saldo is not a pre-selection: it needs the approved rates');
});
