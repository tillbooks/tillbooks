// @ts-nocheck
/**
 * V14 and E2 of the VAT benchmark (26.12.2026): `vat_code_upsert` turned a code that stands, a seeded one too, into
 * another tax in one call and wiped its name. What must hold: a taken name is asked about, the same code sent again
 * goes through, a call without a label keeps the label, the setting and the per-call word both decide, a code with
 * bookings never changes, and another company in the same database is not touched. Invented book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `cnt-${(n += 1)}`;

function book({ deps = freshDeps(), name = 'Atelier Lindenhof GmbH' } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-01-05T09:00:00.000Z');
  const b = { deps };
  b.workspaceId = mintWorkspace(deps, name, key()).workspaceId;
  b.run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (verb, input) => {
    const r = b.run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  const accounts = b.must('list_accounts').accounts;
  b.acc = (number) => accounts.find((a) => a.number === number).id;
  b.code = (code) => {
    const c = b.must('vat_codes', { includeArchived: true }).taxCodes.find((x) => x.code === code);
    return c === undefined ? null : [c.kind, c.rateBp, c.formLine, c.label];
  };
  return b;
}
const AS_303 = { kind: 'output', rateBp: 810, formLine: '303' };

test('V14: a seeded code is not turned into another tax in one call, and the next sale books what the code said', () => {
  const b = book();
  const stands = b.code('UST26');
  assert.deepEqual(stands.slice(0, 3), ['output', 260, '313']);
  const r = b.run('vat_code_upsert', { code: 'UST26', ...AS_303 });
  assert.deepEqual([r.ok, r.error, r.field, r.setting], [false, 'tax_code_exists', 'ifExists', 'vat.code_overwrite']);
  assert.deepEqual(r.stands, { kind: 'output', rateBp: 260, formLine: '313', label: stands[3], active: true });
  assert.deepEqual(r.asked, AS_303);
  assert.deepEqual(b.code('UST26'), stands);
  // The sale of the benchmark: 1'000.00 with UST26 is 26.00 on Ziffer 313, not 81.00 on 303.
  b.must('post_entry', { date: '2026-02-10', source: 'manual', description: 'Verkauf', lines: [{ account: b.acc('1020'), debit: 102600 }, { account: b.acc('3200'), credit: 100000, taxCode: 'UST26' }, { account: b.acc('2200'), credit: 2600 }] });
  const lines = b.must('vat_return', { periodStart: '2026-01-01', periodEnd: '2026-03-31' }).lines;
  assert.deepEqual([lines.find((l) => l.code === '313')?.taxMinor, lines.find((l) => l.code === '303')], [2600, undefined]);
});

test('an own code held by an item: asked about too, and the refusal does not keep the key', () => {
  const b = book();
  b.must('vat_code_upsert', { code: 'UY', ...AS_303, label: 'Eigener Code' });
  b.must('create_item', { name: 'Reparatur', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UY' });
  const again = { code: 'UY', kind: 'exempt', rateBp: 0, formLine: '230', idempotencyKey: 'same-key' };
  assert.equal(b.run('vat_code_upsert', again).error, 'tax_code_exists');
  assert.deepEqual(b.code('UY'), ['output', 810, '303', 'Eigener Code']);
  // Corrected and sent again under the same key: it goes through, with the word.
  b.must('vat_code_upsert', { ...again, ifExists: 'replace' });
  assert.deepEqual(b.code('UY'), ['exempt', 0, '230', 'Eigener Code']);
});

test('the same code sent again goes through, and so does another name, without the word', () => {
  const b = book();
  const stands = b.code('UST81');
  b.must('vat_code_upsert', { code: 'UST81', kind: stands[0], rateBp: stands[1], formLine: stands[2] });
  assert.deepEqual(b.code('UST81'), stands);
  b.must('vat_code_upsert', { code: 'UST81', kind: stands[0], rateBp: stands[1], formLine: stands[2], label: 'Normalsatz Inland' });
  assert.equal(b.code('UST81')[3], 'Normalsatz Inland');
  b.must('vat_code_upsert', { code: 'UST81', kind: stands[0], rateBp: stands[1], formLine: stands[2], ifExists: 'refuse' });
});

test('E2: a call without a label keeps the label; null or an empty one clears it', () => {
  const b = book();
  b.must('vat_code_upsert', { code: 'UY', ...AS_303, label: 'Eigener Code' });
  b.must('vat_code_upsert', { code: 'UY', ...AS_303 });
  assert.equal(b.code('UY')[3], 'Eigener Code');
  b.must('vat_code_upsert', { code: 'UY', kind: 'output', rateBp: 260, formLine: '313', ifExists: 'replace' });
  assert.deepEqual(b.code('UY'), ['output', 260, '313', 'Eigener Code']);
  b.must('vat_code_upsert', { code: 'UY', kind: 'output', rateBp: 260, formLine: '313', label: null });
  assert.ok([null, '', undefined].includes(b.code('UY')[3]));
  b.must('vat_code_upsert', { code: 'UY', kind: 'output', rateBp: 260, formLine: '313', label: 'Wieder da' });
  b.must('vat_code_upsert', { code: 'UY', kind: 'output', rateBp: 260, formLine: '313', label: '' });
  assert.ok([null, '', undefined].includes(b.code('UY')[3]));
});

test('the setting: `replace` changes without a question as before, and the per-call `refuse` still wins', () => {
  const b = book();
  b.must('settings_set', { key: 'vat.code_overwrite', value: 'replace' });
  assert.equal(b.run('vat_code_upsert', { code: 'UST26', ...AS_303, ifExists: 'refuse' }).error, 'tax_code_exists');
  b.must('vat_code_upsert', { code: 'UST26', ...AS_303 });
  assert.deepEqual(b.code('UST26').slice(0, 3), ['output', 810, '303']);
});

test('a new code needs no word, a wrong word is refused, and a code with bookings never changes', () => {
  const b = book();
  b.must('vat_code_upsert', { code: 'NEU', ...AS_303 });
  assert.deepEqual([b.run('vat_code_upsert', { code: 'NEU2', ...AS_303, ifExists: 'overwrite' }).error, b.code('NEU2')], ['invalid_input', null]);
  b.must('post_entry', { date: '2026-02-10', source: 'manual', description: 'Verkauf', lines: [{ account: b.acc('1020'), debit: 108100 }, { account: b.acc('3200'), credit: 100000, taxCode: 'NEU' }, { account: b.acc('2200'), credit: 8100 }] });
  assert.equal(b.run('vat_code_upsert', { code: 'NEU', kind: 'output', rateBp: 260, formLine: '313', ifExists: 'replace' }).error, 'referenced_code_immutable');
  assert.deepEqual(b.code('NEU').slice(0, 3), ['output', 810, '303']);
});

test('§H-TENANT: the same code name in another company of the same database is not asked about and not touched', () => {
  const deps = freshDeps();
  const mine = book({ deps });
  const other = book({ deps, name: 'Velowerk Sihl GmbH' });
  mine.must('vat_code_upsert', { code: 'UY', ...AS_303, label: 'Meiner' });
  // New in the other company: no question there.
  other.must('vat_code_upsert', { code: 'UY', kind: 'exempt', rateBp: 0, formLine: '230', label: 'Anderer' });
  assert.deepEqual(mine.code('UY'), ['output', 810, '303', 'Meiner']);
  other.must('settings_set', { key: 'vat.code_overwrite', value: 'replace' });
  assert.equal(mine.run('vat_code_upsert', { code: 'UY', kind: 'output', rateBp: 260, formLine: '313' }).error, 'tax_code_exists');
  // A change in the other company (its setting lets it through) writes its own row only.
  other.must('vat_code_upsert', { code: 'UY', kind: 'output', rateBp: 260, formLine: '313', label: 'Anderer, neu' });
  assert.deepEqual(other.code('UY'), ['output', 260, '313', 'Anderer, neu']);
  assert.deepEqual(mine.code('UY'), ['output', 810, '303', 'Meiner']);
});
