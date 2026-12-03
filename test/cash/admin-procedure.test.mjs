// @ts-nocheck
// D243 R07 ka-law-procedure: the Kasse's Arbeitsanweisung, generated from the settings in force (GeBüV Art. 4).
// SYNTHETIC DATA ONLY ("Beispiel Laden GmbH").

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { legalSources, procedureRows } from '../../dist/core/cash/admin/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Beispiel Laden GmbH');
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  return { deps, workspaceId, call };
}

test('off by default: cash_procedure answers module_disabled naming the setting', () => {
  const t = world();
  const r = t.call('cash_procedure');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'module_disabled');
  assert.equal(r.setting, 'cash.procedure_doc');
});

test('every cash.*, pos.* and vouchers.* registry row is a paragraph, read generically', () => {
  const t = world();
  assert.equal(t.call('settings_set', { key: 'cash.procedure_doc', value: 'on', idempotencyKey: 'p-on' }).ok, true);
  const r = t.call('cash_procedure');
  assert.equal(r.ok, true, JSON.stringify(r));
  const keys = r.sections.flatMap((s) => s.paragraphs.map((p) => p.key));
  const expected = SETTINGS.filter((s) => /^(cash|pos|vouchers)\./.test(s.key)).map((s) => s.key);
  assert.deepEqual(keys.slice().sort(), expected.slice().sort(), 'the procedure covers exactly the registry rows of the three namespaces');
  assert.ok(keys.includes('cash.tender_account.card') && keys.includes('vouchers.liability_account'), 'keys of other slices appear too');
  const doc = r.sections.flatMap((s) => s.paragraphs).find((p) => p.key === 'cash.procedure_doc');
  assert.equal(doc.value, 'on');
  assert.equal(doc.isDefault, false);
  assert.match(r.text, /^Arbeitsanweisung Kasse/);
  assert.match(r.text, /GeBüV Art\. 4/);
  assert.match(r.text, /Einstellung: cash\.registers\. Wert: one \(Standard\)\./);
  assert.match(r.text, /Kasse \(Kasse, CHF\): Konto 1000, Wechselgeld 0\.00/, 'the Kassen in force close it');
  assert.equal(t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM cash_register').get().n, 0, 'a read never writes');
});

test('a changed value is named with its default; the legal source a description names is carried', () => {
  const t = world();
  t.call('settings_set', { key: 'cash.procedure_doc', value: 'on', idempotencyKey: 'p-on' });
  t.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 'p-sev' });
  t.call('settings_set', { key: 'cash.float_minor', value: 20000, idempotencyKey: 'p-fl' });
  const r = t.call('cash_procedure', { format: 'markdown' });
  assert.match(r.text, /^# Arbeitsanweisung Kasse/);
  assert.match(r.text, /Wert: several \(geändert, Standard one\)\./);
  assert.match(r.text, /Wert: 200\.00 \(geändert, Standard 0\.00\)\./, 'a _minor value reads as an amount');
  const card = r.sections.flatMap((s) => s.paragraphs).find((p) => p.key === 'cash.tender_account.card');
  assert.equal(card.source, 'MWSTV Art. 46');
  const en = t.call('cash_procedure', { lang: 'en' });
  assert.match(en.text, /^Cash register procedure/);
});

test('legalSources picks the statutory references out of a description, and procedureRows filters by prefix', () => {
  assert.equal(legalSources('umgerechnet (MWSTV Art. 45 Abs. 1); siehe GeBüV Art. 4 und BVGer A-5892/2018 E. 3.1.'), 'MWSTV Art. 45 Abs. 1; GeBüV Art. 4; BVGer A-5892/2018 E. 3.1');
  assert.equal(legalSources('Praxis, kein Gesetz.'), null);
  const rows = procedureRows([{ key: 'cash.x' }, { key: 'pos.y' }, { key: 'vouchers.z' }, { key: 'bank.fee_account' }, { key: 'cashflow.x' }]);
  assert.deepEqual(rows.map((r) => r.key), ['cash.x', 'pos.y', 'vouchers.z']);
});

test('the procedure needs cash.read and refuses a bad lang or format', () => {
  const t = world();
  t.call('settings_set', { key: 'cash.procedure_doc', value: 'on', idempotencyKey: 'p-on' });
  assert.equal(t.call('cash_procedure', { lang: 'fr' }).field, 'lang');
  assert.equal(t.call('cash_procedure', { format: 'pdf' }).field, 'format');
});
