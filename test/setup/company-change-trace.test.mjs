// S2 (ERP-ERRORS-2312): the company's own identity never changes without a trace. Name, UID, MWST number, legal form,
// IBAN, payee name and address, VAT method and timing, currency, fiscal year start and the default payment terms each
// append one row to the configuration ledger (`config_change`, append-only): who, when, the old and the new value.
//
// SYNTHETIC BY CONSTRUCTION: every company, UID and address here is invented; the IBANs are the published SIX samples.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';

const IBAN_A = 'CH9300762011623852957';
const IBAN_B = 'CH5604835012345678009';
const QR_IBAN = 'CH4431999123000889012';
const ADDRESS = { street: 'Probeweg', buildingNo: '7', zip: '0000', town: 'Musterort', country: 'CH' };

const okOf = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

/** A book with a clock the test moves. */
function world() {
  let now = '2026-03-02T09:00:00.000Z';
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const run = (name, input, actor = 'studio') => getAction(name).run({ ...deps, actor }, input);
  const make = (name) => okOf(run('create_workspace', { name, idempotencyKey: `ws-${name}` })).workspaceId;
  const workspaceId = make('Probe Alpha GmbH');
  const call = (name, input = {}, actor = 'studio') => run(name, { workspaceId, ...input }, actor);
  const rows = (ws = workspaceId) =>
    store.db.prepare("SELECT * FROM config_change WHERE workspace_id = ? AND object LIKE 'company.%' ORDER BY rowid").all(ws);
  const brief = (list) => list.map((r) => [r.object, r.before_json === null ? null : JSON.parse(r.before_json), r.after_json === null ? null : JSON.parse(r.after_json)]);
  const audits = () =>
    store.db.prepare("SELECT actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace' AND action = 'update' ORDER BY rowid").all(workspaceId);
  return { store, deps, run, make, call, rows, brief, audits, workspaceId, at: (iso) => (now = iso) };
}

test('S2: our own IBAN changes, and the ledger says who, when, from what and to what', () => {
  const w = world();
  okOf(w.call('set_creditor_profile', { iban: IBAN_A }));
  w.at('2026-05-04T14:30:00.000Z');
  okOf(w.call('set_creditor_profile', { iban: IBAN_B }, 'user-berta'));
  const change = w.rows().filter((r) => r.object === 'company.creditorIban');
  assert.deepEqual(w.brief(change), [
    ['company.creditorIban', null, IBAN_A],
    ['company.creditorIban', IBAN_A, IBAN_B],
  ]);
  assert.equal(change[1].actor, 'user-berta');
  assert.equal(change[1].at, '2026-05-04T14:30:00.000Z');
  assert.equal(change[1].seat, 'person');
  assert.equal(change[1].op, 'set');
  assert.equal(okOf(w.call('get_company_profile')).profile.creditorIban, IBAN_B);
});

test('S2: name, legal form, UID, MWST number and payment terms: one row each, one act is one change set', () => {
  const w = world();
  okOf(w.call('update_company_profile', { name: 'Probe Beta GmbH', legalForm: 'gmbh', uid: 'CHE-111.222.338', mwstNo: 'CHE-111.222.338 MWST', defaultPaymentTermsDays: 20 }));
  const rows = w.rows();
  assert.deepEqual(w.brief(rows), [
    ['company.name', 'Probe Alpha GmbH', 'Probe Beta GmbH'],
    ['company.legalForm', null, 'gmbh'],
    ['company.uid', null, 'CHE-111.222.338'],
    ['company.mwstNo', null, 'CHE-111.222.338 MWST'],
    ['company.defaultPaymentTermsDays', rows[4] && JSON.parse(rows[4].before_json ?? 'null'), 20],
  ]);
  assert.equal(new Set(rows.map((r) => r.change_set)).size, 1);
  okOf(w.call('update_company_profile', { defaultPaymentTermsDays: null }));
  assert.deepEqual(w.brief(w.rows().slice(-1)), [['company.defaultPaymentTermsDays', 20, null]]);
  assert.equal(w.rows().at(-1).op, 'reset');
});

test('S2: the payee name and address of the QR-bill', () => {
  const w = world();
  okOf(w.call('set_creditor_profile', { iban: IBAN_A, address: ADDRESS }));
  okOf(w.call('set_creditor_profile', { creditorName: 'Probe Alpha Verkauf', address: { ...ADDRESS, buildingNo: '9' } }));
  assert.deepEqual(w.brief(w.rows().slice(-2)), [
    ['company.creditorName', 'Probe Alpha GmbH', 'Probe Alpha Verkauf'],
    ['company.creditorAddress', ADDRESS, { ...ADDRESS, buildingNo: '9' }],
  ]);
  // A company without a house number: the trace holds the address as it is stored, and a blank one is no change.
  const { buildingNo: _none, ...noNumber } = ADDRESS;
  okOf(w.call('set_creditor_profile', { iban: IBAN_A, creditorName: 'Probe Alpha Verkauf', address: noNumber }));
  assert.deepEqual(w.brief(w.rows().slice(-1)), [['company.creditorAddress', { ...ADDRESS, buildingNo: '9' }, noNumber]]);
  const after = w.rows().length;
  okOf(w.call('set_creditor_profile', { iban: IBAN_A, creditorName: 'Probe Alpha Verkauf', address: { ...noNumber, buildingNo: ' ' } }));
  assert.equal(w.rows().length, after);
});

test('S2: the VAT method and its timing, through both verbs that write them, and the currency and fiscal year', () => {
  const w = world();
  okOf(w.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }));
  okOf(w.call('vat_configure', { method: 'effektiv', timing: 'ist', registered: true, vatNumber: 'CHE-111.222.338 MWST', idempotencyKey: 'v1' }));
  okOf(w.call('set_fiscal_config', { baseCurrency: 'EUR', fiscalYearStart: '07-01' }));
  const of = (object) => w.brief(w.rows().filter((r) => r.object === object));
  assert.deepEqual(of('company.vatMethod').at(-1)?.[2], 'effektiv');
  assert.deepEqual(of('company.vatAccounting').at(-1), ['company.vatAccounting', 'soll', 'ist']);
  assert.deepEqual(of('company.mwstNo'), [['company.mwstNo', null, 'CHE-111.222.338 MWST']]);
  assert.deepEqual(of('company.vatRegistered'), [['company.vatRegistered', false, true]]);
  assert.deepEqual(of('company.baseCurrency'), [['company.baseCurrency', 'CHF', 'EUR']]);
  assert.deepEqual(of('company.fiscalYearStart'), [['company.fiscalYearStart', '01-01', '07-01']]);
});

test('S2: what changes nothing writes nothing: the same values again, a replayed key, a refused call', () => {
  const w = world();
  okOf(w.call('set_creditor_profile', { iban: IBAN_A, address: ADDRESS }));
  okOf(w.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'v1' }));
  const n = w.rows().length;
  const audits = w.audits().length;
  okOf(w.call('set_creditor_profile', { iban: IBAN_A, address: ADDRESS }));
  // The same address with its fields in another order is the same address.
  okOf(w.call('set_creditor_profile', { address: { country: 'CH', town: 'Musterort', zip: '0000', buildingNo: '7', street: 'Probeweg' } }));
  okOf(w.call('update_company_profile', { name: 'Probe Alpha GmbH' }));
  okOf(w.call('update_company_profile', {}));
  okOf(w.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'v1' }));
  okOf(w.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'v2' }));
  assert.equal(w.call('set_creditor_profile', { creditorName: 'Andere', iban: 'CH00' }).ok, false);
  assert.equal(w.call('update_company_profile', { name: 'Andere', uid: 'CHE-1' }).ok, false);
  assert.equal(w.call('set_vat_method', { vatMethod: 'nichts', vatAccounting: 'soll' }).ok, false);
  assert.equal(w.rows().length, n);
  assert.equal(w.audits().length, audits);
});

test('S2: every changing act is on the hash-chained audit trail too, and the chain verifies', () => {
  const w = world();
  okOf(w.call('set_creditor_profile', { iban: IBAN_A }, 'user-berta'));
  w.at('2026-05-04T14:30:00.000Z');
  okOf(w.call('update_company_profile', { name: 'Probe Beta GmbH', uid: 'CHE-111.222.338' }));
  assert.deepEqual(w.audits(), [
    { actor: 'user-berta', at: '2026-03-02T09:00:00.000Z' },
    { actor: 'studio', at: '2026-05-04T14:30:00.000Z' },
  ]);
  assert.equal(okOf(w.call('get_audit_log')).chainVerified, true);
});

test('S2: the rows are append-only, and another company neither gets nor sees them', () => {
  const w = world();
  const other = w.make('Probe Gamma GmbH');
  okOf(w.call('set_creditor_profile', { iban: IBAN_A }));
  assert.equal(w.rows(other).length, 0);
  assert.deepEqual(okOf(w.run('config_history', { workspaceId: other, object: 'company.' })).changes, []);
  assert.equal(w.store.db.prepare('SELECT creditor_iban AS i FROM workspace WHERE id = ?').get(other).i, null);
  assert.throws(() => w.store.db.prepare('UPDATE config_change SET actor = ? WHERE workspace_id = ?').run('x', w.workspaceId), /append-only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM config_change WHERE workspace_id = ?').run(w.workspaceId), /append-only/);
});

test('S2: config_history answers the changes, and config_revert names the verb that takes one back instead of doing it', () => {
  const w = world();
  okOf(w.call('set_creditor_profile', { iban: IBAN_A }));
  okOf(w.call('set_creditor_profile', { iban: IBAN_B }));
  const history = okOf(w.call('config_history', { object: 'company.creditorIban' })).changes;
  assert.deepEqual(history.map((c) => [c.before, c.after, c.actor]), [
    [IBAN_A, IBAN_B, 'studio'],
    [null, IBAN_A, 'studio'],
  ]);
  const back = w.call('config_revert', { changeSet: history[0].changeSet, idempotencyKey: 'r1' });
  const entry = (back.notRestored ?? back.rows ?? [])[0];
  assert.equal(entry?.cause, 'layer_not_in_package', JSON.stringify(back));
  assert.deepEqual(entry.wayBack, ['set_creditor_profile']);
  assert.equal(okOf(w.call('get_company_profile')).profile.creditorIban, IBAN_B);
});

test('S2: the old value is this company\'s own, never another\'s', () => {
  const w = world();
  const other = w.make('Probe Gamma GmbH');
  okOf(w.call('set_creditor_profile', { iban: IBAN_A }));
  okOf(w.run('set_creditor_profile', { workspaceId: other, iban: QR_IBAN }));
  okOf(w.run('set_creditor_profile', { workspaceId: other, iban: IBAN_B }));
  assert.deepEqual(w.brief(w.rows(other).filter((r) => r.object === 'company.creditorIban')), [
    ['company.creditorIban', null, QR_IBAN],
    ['company.creditorIban', QR_IBAN, IBAN_B],
  ]);
  assert.deepEqual(w.brief(w.rows().filter((r) => r.object === 'company.creditorIban')), [['company.creditorIban', null, IBAN_A]]);
});

test('S2: the way back is the verb that sets the fact, for each of them', () => {
  const w = world();
  okOf(w.call('set_fiscal_config', { baseCurrency: 'EUR', fiscalYearStart: '07-01' }));
  okOf(w.call('update_company_profile', { name: 'Probe Beta GmbH', uid: 'CHE-111.222.338', mwstNo: 'CHE-111.222.338 MWST', legalForm: 'gmbh', defaultPaymentTermsDays: 20 }));
  okOf(w.call('set_creditor_profile', { creditorName: 'Probe Alpha Verkauf', address: ADDRESS, iban: IBAN_A }));
  okOf(w.call('vat_configure', { method: 'effektiv', timing: 'ist', registered: true, idempotencyKey: 'v1' }));
  const wayOf = (object) => {
    const [change] = okOf(w.call('config_history', { object })).changes;
    const back = w.call('config_revert', { changeSet: change.changeSet, idempotencyKey: `r-${object}` });
    return back.notRestored.find((r) => r.object === object)?.wayBack;
  };
  const verbs = {
    update_company_profile: ['name', 'legalForm', 'uid', 'mwstNo', 'defaultPaymentTermsDays'],
    set_creditor_profile: ['creditorName', 'creditorAddress', 'creditorIban'],
    set_fiscal_config: ['baseCurrency', 'fiscalYearStart'],
    vat_configure: ['vatMethod', 'vatAccounting', 'vatRegistered'],
  };
  for (const [verb, fields] of Object.entries(verbs)) for (const field of fields) assert.deepEqual(wayOf(`company.${field}`), [verb], field);
});

test('S2: the bootstrap traces what it set, in the ledger and on the audit chain', () => {
  const w = world();
  for (const [i, method] of ['effektiv, soll', 'Saldo', ''].entries()) {
    const made = okOf(w.run('bootstrap_workspace', { description: `Probe Kappa ${i} GmbH, ${method}, CHE-111.222.338 MWST`, idempotencyKey: `b-${i}` })).workspaceId;
    const rows = w.rows(made);
    assert.deepEqual(w.brief(rows.filter((r) => r.object === 'company.mwstNo')), [['company.mwstNo', null, 'CHE-111.222.338 MWST']], method);
    const lines = w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace' AND action = 'update'").get(made).n;
    assert.equal(lines, new Set(rows.map((r) => r.change_set)).size, `one audit line per act (${method})`);
    assert.ok(lines > 0);
    assert.equal(okOf(w.run('get_audit_log', { workspaceId: made })).chainVerified, true);
  }
});

test('S2: a copy masks the company it names and leaves the other rows of a shared file alone', () => {
  const w = world();
  const other = w.make('Probe Gamma GmbH');
  okOf(w.call('set_creditor_profile', { iban: IBAN_A }));
  okOf(w.run('set_creditor_profile', { workspaceId: other, iban: IBAN_B }));
  const untouched = w.rows(other);
  w.store.db.exec('DROP TRIGGER config_change_no_update; DROP TRIGGER company_profile_change_no_update');
  applySanitization(w.store.db, { level: 'pseudonymize', workspaceIds: [w.workspaceId], policy: { maskScope: 'name_patterns', storedFiles: 'keep', ahvNumbers: 'blank' } });
  assert.doesNotMatch(JSON.stringify(w.rows()), new RegExp(IBAN_A));
  assert.deepEqual(w.rows(other), untouched);
});

test('S2: a failing trace takes the change with it: no new IBAN without its row', () => {
  const w = world();
  okOf(w.call('set_creditor_profile', { iban: IBAN_A }));
  w.store.db.exec("CREATE TEMP TRIGGER no_trace BEFORE INSERT ON config_change BEGIN SELECT RAISE(ABORT, 'no trace'); END;");
  let answered = null;
  try {
    answered = w.call('set_creditor_profile', { iban: IBAN_B });
  } catch {
    answered = { ok: false };
  }
  assert.equal(answered.ok, false, JSON.stringify(answered));
  w.store.db.exec('DROP TRIGGER no_trace');
  assert.equal(okOf(w.call('get_company_profile')).profile.creditorIban, IBAN_A);
});

for (const maskScope of ['all_text', 'name_patterns']) {
  test(`S2: a masked copy (${maskScope}) carries no real name, UID, address or IBAN in the trace`, () => {
    const w = world();
    okOf(w.call('set_creditor_profile', { iban: QR_IBAN, creditorName: 'Zwirbelwerk Quast', address: { ...ADDRESS, street: 'Quastengasse', town: 'Zwirbelheim' } }));
    okOf(w.call('set_creditor_profile', { iban: IBAN_B }));
    okOf(w.call('update_company_profile', { name: 'Zwirbelwerk Quast GmbH', uid: 'CHE-111.222.338', mwstNo: 'CHE-111.222.338 MWST' }));
    const before = w.rows();
    assert.match(JSON.stringify(before), /Zwirbel.*CH5604835012345678009/, 'the original holds them');
    w.store.db.exec('DROP TRIGGER config_change_no_update; DROP TRIGGER company_profile_change_no_update');
    applySanitization(w.store.db, { level: 'pseudonymize', workspaceIds: [], policy: { maskScope, storedFiles: 'keep', ahvNumbers: 'blank' } });
    // Every row of the ledger: the default level masks the object's path too, so a filter on it would see nothing.
    const all = w.store.db.prepare('SELECT * FROM config_change WHERE workspace_id = ?').all(w.workspaceId);
    const text = JSON.stringify(all);
    assert.doesNotMatch(text, /Zwirbel|Quast|111\.222\.333|CH4431999123000889012|CH5604835012345678009/);
    assert.equal(all.length, before.length, 'the trace itself stays');
    assert.deepEqual(all.map((r) => [r.actor, r.at, r.op]), before.map((r) => [r.actor, r.at, r.op]), 'who and when stay');
    for (const r of all) for (const j of [r.before_json, r.after_json]) if (j !== null) JSON.parse(j);
  });
}
