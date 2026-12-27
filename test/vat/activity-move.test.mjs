// @ts-nocheck
/**
 * V5 of the VAT benchmark (A06 US-A06.8): turnover moved between the accounts of two flat-rate activities without a VAT code.
 * Velowerk Sihl, invented: Reparatur 5,3 % on 3400, Handel 2,1 % on 3200.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVITIES, H1, book, must, velowerk } from './velowerk-world.mjs';

const MOVE = [['3400', 200_000], ['3200', -200_000]];
const sold = (options, extra) => {
  const w = velowerk(options, extra);
  w.invoice([['3400', 200_000]]);
  return w;
};
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
const stands = (w) => ['journal_entry', 'journal_line', 'audit_log', 'vat_activity_move', 'idempotency'].map((t) => { try { return count(w, t); } catch { return t; } });

test('an untagged move is refused with both activities and the same entry with its code; nothing is written', () => {
  const w = sold();
  const before = stands(w);
  const r = w.post('2026-06-10', MOVE, { idempotencyKey: 'move' });
  assert.equal(r.error, 'activity_move_needs_code');
  assert.deepEqual([r.from, r.to], [
    [{ activityId: 'reparatur', name: 'Reparatur', rateBp: 530, accountNumbers: ['3400'], amountMinor: 200_000 }],
    [{ activityId: 'handel', name: 'Handel', rateBp: 210, accountNumbers: ['3200'], amountMinor: 200_000 }],
  ]);
  assert.deepEqual([r.taxCodes, r.setting], [['UST81'], 'vat.activity_move_without_code']);
  assert.deepEqual(stands(w), before);
  assert.equal(w.payable(H1), 11_459);
  // The answered entry, sent as it is under the same key, moves the tax: 2'162.00 at 2,1 %.
  const sent = () => w.try('post_entry', { date: '2026-06-10', source: 'manual', description: 'Muster', lines: r.tagged, idempotencyKey: 'move' });
  const first = must(sent());
  assert.equal(must(sent()).entryId, first.entryId);
  assert.deepEqual(w.journal(first.entryId), ['3400 200000 UST81', '3200 -200000 UST81']);
  assert.equal(w.payable(H1), 4_540);
  assert.equal(count(w, 'vat_activity_move'), 0);
});

test("activityMove 'untaxed' books it on the record, with a reason or without, once per key; the tax stays", () => {
  const w = sold();
  const send = () => w.post('2026-06-10', MOVE, { activityMove: 'untaxed', overrideReason: ' Abschlussumbuchung ', idempotencyKey: 'untaxed' });
  const { entryId } = must(send());
  assert.equal(must(send()).entryId, entryId);
  must(w.post('2026-06-11', MOVE, { activityMove: 'untaxed' }));
  const rows = w.store.db.prepare('SELECT * FROM vat_activity_move ORDER BY rowid').all();
  assert.deepEqual(rows.map((r) => [r.entry_id === entryId, r.reason, JSON.parse(r.moves).from[0].amountMinor]), [[true, 'Abschlussumbuchung', 200_000], [false, null, 200_000]]);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'activity_move_untaxed'").get().n, 2);
  assert.equal(w.payable(H1), 11_459);
  assert.throws(() => w.store.db.prepare("UPDATE vat_activity_move SET reason = 'x'").run(), /append_only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM vat_activity_move').run(), /append_only/);
  assert.equal(w.post('2026-06-12', MOVE, { activityMove: 'taxed' }).error, 'invalid_input');
});

test('vat.activity_move_without_code = accept books it as before', () => {
  const w = sold();
  w.do('settings_set', { key: 'vat.activity_move_without_code', value: 'accept' });
  must(w.post('2026-06-10', MOVE));
  assert.equal(w.payable(H1), 11_459);
  assert.equal(count(w, 'vat_activity_move'), 0);
});

test('only the move is asked: an accrual, a loss, one activity, two of one rate, a coded move, an effektiv book all post', () => {
  const w = sold({}, { handel: ['3800'] });
  for (const lines of [
    [['3400', 50_000], ['2300', -50_000]],
    [['1100', 50_000], ['3400', -50_000]],
    [['3200', 1_000], ['3800', -1_000]],
    [['3400', 1_000, 'UST81'], ['3200', -1_000, 'UST81']],
    [['3400', 1_000], ['3200', -1_000], ['3400', -1_000], ['3200', 1_000]],
  ]) must(w.post('2026-06-10', lines), JSON.stringify(lines));
  const same = book({ method: 'saldo', name: 'Velowerk Sihl' });
  same.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, saldoRates: [{ rateBp: 530 }], saldoActivities: ACTIVITIES.map((a) => ({ ...a, rateBp: 530 })) });
  must(same.post('2026-06-10', MOVE));
  must(book().post('2026-06-10', MOVE));
});

test('a move among other lines, a typed «none» and a stored draft are asked too; two codes on the account fill none in', () => {
  const w = sold();
  assert.equal(w.post('2026-06-10', [...MOVE, ['6500', 1_000], ['1020', -1_000]]).error, 'activity_move_needs_code');
  assert.equal(w.post('2026-06-10', [['3400', 200_000, 'none'], ['3200', -200_000, 'none']]).error, 'activity_move_needs_code');
  // Not the whole sum moves: the coded form would need its own VAT legs, so none is offered.
  const part = w.post('2026-06-10', [['3400', 200_000], ['3200', -150_000], ['1020', -50_000]]);
  assert.deepEqual([part.error, part.taggedMissing, part.tagged, part.from[0].amountMinor, part.to[0].amountMinor], ['activity_move_needs_code', 'vat_lines_needed', null, 200_000, 150_000]);
  w.invoice([['3400', 100_000, 'UST26']]);
  const two = w.post('2026-06-10', MOVE);
  assert.deepEqual([two.taxCodes, two.tagged, two.taggedMissing], [['UST81', 'UST26'], null, 'several_codes']);
});

test('the composer says the same before the entry is posted, with and without the override', () => {
  const w = sold();
  const lines = MOVE.map(([n, m]) => ({ account: w.acc(n), ...(m > 0 ? { debit: m } : { credit: -m }) }));
  const verdict = (more) => must(w.call('compose_entry', { mode: 'expand', date: '2026-06-10', lines, ...more })).verdict;
  assert.equal(verdict().error, 'activity_move_needs_code');
  assert.deepEqual(verdict({ activityMove: 'untaxed' }), { ok: true });
});

test('the reversal of a move booked without a code passes', () => {
  const w = sold();
  const { entryId } = must(w.post('2026-06-10', MOVE, { activityMove: 'untaxed' }));
  must(w.try('reverse_entry', { entryId, date: '2026-06-11' }));
});
