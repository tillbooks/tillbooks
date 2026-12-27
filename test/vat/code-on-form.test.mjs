/**
 * A05 US-A05.10 (V5 of 24.12.2026): a new or changed VAT code needs a box the official form has for its kind and a rate the law has
 * for that box. What must hold: every seeded code, every vintage with its own rates and a correction code pass, a code that stands is never judged, `accept` is the
 * TILL of before. Driven through the registry, invented codes only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { DEFAULT_TAX_CODES } from '../../dist/core/vat/enums.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixedClock } from '../../dist/core/clock.js';

const KEY = 'vat.code_check';
let n = 0;
const key = () => `cof-${(n += 1)}`;

function book(deps = freshDeps()) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-05-20T09:00:00.000Z');
  const { workspaceId } = mintWorkspace(deps, 'Codes AG', key());
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const must = (name, input) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  const save = (kind, rateBp, formLine, more = {}) => run('vat_code_upsert', { code: `C${(n += 1)}`, kind, rateBp, formLine, ...more });
  const codes = () => must('vat_codes', { includeArchived: true }).taxCodes ?? must('vat_codes', { includeArchived: true }).codes;
  return { deps, workspaceId, run, must, save, codes };
}

test('US-A05.10: a box or a rate no form has is refused with the ones it has, and nothing is saved', () => {
  const b = book();
  const before = b.codes().length;
  for (const [kind, rateBp, formLine, field] of [
    ['output', 810, '999', 'formLine'],
    ['output', 810, '400', 'formLine'],
    ['output', 810, '383', 'formLine'],
    ['input', 810, '303', 'formLine'],
    ['reverse_charge', 810, '303', 'formLine'],
    ['zero', 0, '230', 'formLine'],
    ['exempt', 810, '230', 'rateBp'],
    ['zero', 810, '220', 'rateBp'],
    ['output', 1234, '303', 'rateBp'],
    ['output', 260, '303', 'rateBp'],
    ['output', 810, '313', 'rateBp'],
    ['output', 0, '303', 'rateBp'],
    ['input', 1234, '400', 'rateBp'],
    ['import', 810, '415', 'formLine'],
    ['reverse_charge', 0, '383', 'rateBp'],
    ['reverse_charge', 1234, '383', 'rateBp'],
    ['output', 810, '343', 'rateBp'],
    // A rate of before 2018 on a box of today, and the other way round.
    ['output', 800, '303', 'rateBp'],
    ['output', 760, '302', 'rateBp'],
    ['output', 240, '313', 'rateBp'],
    ['reverse_charge', 760, '383', 'rateBp'],
    ['output', 810, '301', 'rateBp'],
    ['output', 770, '301', 'rateBp'],
    ['reverse_charge', 810, '381', 'rateBp'],
    // The boxes of the Saldo form are the return's own.
    ['output', 810, '323', 'formLine'],
    ['output', 260, '333', 'formLine'],
  ]) {
    const r = b.save(kind, rateBp, formLine);
    assert.deepEqual([r.error, r.field, r.setting], ['tax_code_not_on_form', field, KEY], `${kind} ${rateBp} ${formLine}`);
    assert.ok((field === 'formLine' ? r.allowedFormLines : r.allowedRatesBp).length > 0);
  }
  assert.equal(b.codes().length, before);
});

test('US-A05.10: every seeded code, every vintage and the whole-line tax of a customs assessment pass', () => {
  const b = book();
  for (const c of DEFAULT_TAX_CODES) assert.equal(b.save(c.kind, c.rateBp, c.formLine).ok, true, c.code);
  for (const [kind, rateBp, formLine] of [
    ['output', 760, '300'], ['output', 760, '301'], ['output', 800, '301'], ['output', 770, '302'], ['output', 770, '303'], ['output', 240, '311'], ['output', 250, '312'],
    ['output', 370, '342'], ['output', 380, '343'], ['reverse_charge', 770, '382'], ['reverse_charge', 260, '383'], ['reverse_charge', 800, '381'],
    ['input', 810, '400'], ['input', 250, '400'], ['input', 0, '410'], ['input', 810, '415'], ['input', 810, '420'], ['import', 10000, '400'], ['import', 0, '405'],
    ['zero', 0, '225'], ['zero', 0, '280'], ['exempt', 0, '280'], ['none', 0, '000'],
  ]) assert.equal(b.save(kind, rateBp, formLine).ok, true, `${kind} ${rateBp} ${formLine}`);
});

test('US-A05.10: a day in validFrom opens nothing, whatever it says', () => {
  const b = book();
  for (const validFrom of ['2028-01-01', '2099-01-01']) assert.equal(b.save('output', 1234, '303', { validFrom }).field, 'rateBp', validFrom);
  // What is no day is refused for itself (US-A05.11).
  for (const validFrom of ['31.12.2020', 'zzzz']) assert.equal(b.save('output', 1234, '303', { validFrom }).field, 'validFrom', validFrom);
});

test('US-A05.10: a refusal names no box the return would not use, and leaves the key free for the corrected code', () => {
  const b = book();
  assert.deepEqual(b.save('zero', 0, '999').allowedFormLines, ['220', '221']);
  assert.deepEqual(b.save('exempt', 0, '999').allowedFormLines, ['230']);
  const wrong = { code: 'NEU', kind: 'output', rateBp: 800, formLine: '303', idempotencyKey: 'cof-same' };
  assert.equal(b.run('vat_code_upsert', wrong).error, 'tax_code_not_on_form');
  b.must('vat_code_upsert', { ...wrong, rateBp: 810 });
});

test('US-A05.10: a correction code of the input tax reports in its own box', () => {
  const b = book();
  b.must('vat_code_upsert', { code: 'VSTK', kind: 'input', rateBp: 810, formLine: '415' });
  const acc = (number) => b.must('list_accounts').accounts.find((a) => a.number === number).id;
  const lines = (n, taxCode, side, other) => [{ account: acc('4200'), [side]: n, taxCode, supplyDate: '2026-02-10' }, { account: acc('1170'), [side]: n * 0.081 }, { account: acc('2000'), [other]: n * 1.081 }];
  b.must('post_entry', { date: '2026-02-10', source: 'manual', lines: lines(1000000, 'VST-M', 'debit', 'credit') });
  b.must('post_entry', { date: '2026-02-11', source: 'manual', lines: lines(100000, 'VSTK', 'credit', 'debit') });
  const r = b.must('vat_return', { periodStart: '2026-01-01', periodEnd: '2026-03-31' });
  assert.deepEqual(r.lines.filter((l) => ['400', '415'].includes(l.code)).map((l) => [l.code, l.taxMinor]), [['400', 81000], ['415', -8100]]);
  assert.equal(r.reconciled, true);
});

test('US-A05.10: a code that stands keeps its box and rate, and its label and sentence can change', () => {
  const b = book();
  b.must('settings_set', { key: KEY, value: 'accept' });
  const old = { code: 'ALT', kind: 'exempt', rateBp: 0, formLine: '999' };
  b.must('vat_code_upsert', old);
  b.must('settings_set', { key: KEY, value: 'refuse' });
  b.must('vat_code_upsert', { ...old, label: 'Alte Zeile', paperText: { de: 'Ausbildung' } });
  // Each of the three is a new statement.
  for (const change of [{ formLine: '998' }, { rateBp: 810 }, { kind: 'zero' }]) assert.equal(b.run('vat_code_upsert', { ...old, ...change }).error, 'tax_code_not_on_form', JSON.stringify(change));
  b.must('vat_code_upsert', { ...old, formLine: '230', ifExists: 'replace' });
});

test('US-A05.10: `accept` is the TILL of before, for one company, and the agent cannot set it', () => {
  const a = book();
  const other = book(a.deps);
  a.deps.actor = 'agent';
  assert.notEqual(a.run('settings_set', { key: KEY, value: 'accept' }).applied, true);
  a.deps.actor = 'studio';
  assert.equal(a.save('output', 1234, '999').error, 'tax_code_not_on_form');
  a.must('settings_set', { key: KEY, value: 'accept' });
  for (const [kind, rateBp, formLine] of [['output', 810, '999'], ['exempt', 810, '230'], ['output', 1234, '303']]) assert.equal(a.save(kind, rateBp, formLine).ok, true);
  assert.equal(other.save('output', 1234, '999').error, 'tax_code_not_on_form');
});
