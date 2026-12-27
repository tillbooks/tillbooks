// @ts-nocheck
/** Critic of V5 (A06 US-A06.8), round 1, by a non-author. Velowerk Sihl, invented. A test whose name starts with PINNED was red until its repair. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { callTool } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { ACTIVITIES, H1, must, velowerk } from './velowerk-world.mjs';

const MOVE = [['3400', 200_000], ['3200', -200_000]];
const ASKED = 'activity_move_needs_code';
const sold = (options, extra) => {
  const w = velowerk(options, extra);
  w.invoice([['3400', 200_000]]);
  return w;
};
const count = (w, table, where = '1 = 1') => w.store.db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`).get().n;
const legs = (w, more = {}) => [{ account: w.acc('3400'), debit: 200_000, ...more }, { account: w.acc('3200'), credit: 200_000, ...more }];
const send = (w, lines, more = {}) => w.try('post_entry', { date: '2026-06-10', source: 'manual', description: 'Muster', lines, ...more });
const agent = (w, verb, input) => JSON.parse(callTool(w.deps('agent'), verb, { workspaceId: w.workspaceId, ...input }).content[0].text);
const grant = (w, changes = {}) =>
  w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-07-01' }, saldoRates: [{ rateBp: 620 }, { rateBp: 210 }], saldoActivities: [{ ...ACTIVITIES[0], rateBp: 620 }, ACTIVITIES[1]], ...changes });

test('PINNED (repaired since) tagged, called the same entry and ready to send, keeps the cost centre of each line', () => {
  const w = sold();
  const made = w.do('create_cost_center', { code: '10', name: 'Werkstatt' });
  const id = made.costCenterId ?? made.costCenter?.id ?? made.id;
  const r = send(w, legs(w, { costCenter: id }), { idempotencyKey: 'cc' });
  assert.equal(r.error, ASKED);
  const { entryId } = must(send(w, r.tagged, { idempotencyKey: 'cc' }));
  assert.deepEqual(w.store.db.prepare('SELECT cost_center_id c FROM journal_line WHERE entry_id = ?').all(entryId).map((l) => l.c), [id, id]);
});

test('PINNED (repaired since) tagged keeps the supply day the caller stated: turnover of 2023 is taxed at the rates of 2023', () => {
  const sent = (own) => {
    const w = sold();
    const lines = legs(w, { supplyDate: '2023-12-20' });
    const asked = send(w, lines);
    assert.equal(asked.error, ASKED);
    const { entryId } = must(send(w, own ? lines.map((l) => ({ ...l, taxCode: 'UST81' })) : asked.tagged));
    const days = w.store.db.prepare('SELECT supply_date d, tax_amount_minor t FROM journal_line WHERE entry_id = ?').all(entryId).map((l) => [l.d, l.t]);
    const ret = w.ret(H1);
    return { days, payable: ret.ok ? w.payable(H1) : ret.error };
  };
  assert.deepEqual(sent(false), sent(true));
});

test('PINNED (repaired since) compose_entry of a Vorlage says it books what post_entry refuses', () => {
  const w = sold();
  const saved = w.do('set_bank_standard', { scope: 'manual', label: 'Umbuchung', legs: [{ accountId: w.acc('3400'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Umsatz' } }, { accountId: w.acc('3200'), taxCode: null, side: 'credit', amount: { kind: 'rest' } }] });
  const template = { standardId: saved.standard.id, asks: { 0: 200_000 } };
  const post = w.try('post_entry', { date: '2026-06-10', source: 'manual', template });
  assert.equal(post.error, ASKED);
  must(w.try('post_entry', { date: '2026-06-10', source: 'manual', template, activityMove: 'untaxed' }));
  const verdict = must(w.call('compose_entry', { mode: 'expand', date: '2026-06-10', template })).verdict;
  assert.equal(verdict.error, ASKED);
});

test('tagged with several lines per activity and amounts that round moves the tax or is not offered', () => {
  const w = sold();
  const r = w.post('2026-06-10', [['3400', 33_333], ['3400', 66_667], ['3200', -99_990], ['3200', -10]]);
  assert.equal(r.error, ASKED);
  if (r.tagged !== null) {
    must(send(w, r.tagged));
    assert.deepEqual(w.acts(H1), [['Reparatur', 108_100], ['Handel', 108_100]]);
  }
  const odd = w.post('2026-06-10', [['3400', 10_004], ['3200', -3_335], ['3200', -3_335], ['3200', -3_334]]);
  assert.equal(odd.error, ASKED);
  if (odd.tagged !== null) must(send(w, odd.tagged));
});

test('other lines, an entry in euro and lines already coded: tagged books as answered', () => {
  const w = sold();
  const mixed = w.post('2026-06-10', [...MOVE, ['6500', 1_000], ['1020', -1_000]]);
  assert.deepEqual(w.journal(must(send(w, mixed.tagged)).entryId), ['3400 200000 UST81', '3200 -200000 UST81', '6500 1000', '1020 -1000']);
  const e = sold();
  const euro = send(e, legs(e), { currency: 'EUR', fxRate: '0.95' });
  assert.deepEqual([euro.error, euro.from[0].amountMinor], [ASKED, 190_000]);
  must(send(e, euro.tagged, { currency: 'EUR', fxRate: '0.95' }));
});

test('three activities: each side is named, and the coded entry moves each tax', () => {
  const w = velowerk();
  w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }, { rateBp: 620 }], saldoActivities: [...ACTIVITIES, { activityId: 'kurse', name: 'Kurse', activityCode: '00789', rateBp: 620, accounts: ['3600'] }] });
  w.invoice([['3400', 200_000]]);
  const r = w.post('2026-06-10', [['3400', 200_000], ['3200', -100_000], ['3600', -100_000]]);
  assert.deepEqual([r.from.map((s) => s.name), r.to.map((s) => s.name)], [['Reparatur'], ['Handel', 'Kurse']]);
  must(send(w, r.tagged));
  assert.deepEqual(w.acts(H1).filter(([, base]) => base !== 0), [['Handel', 108_100], ['Kurse', 108_100]]);
});

test('ordinary entries are not asked: a closing by hand, a return, a rebate account of an activity, an accrual; the approval of the entry day decides', () => {
  const w = sold({}, { handel: ['3800'] });
  for (const lines of [
    [['3400', 200_000], ['3200', 50_000], ['3800', -1_000], ['2979', -249_000]],
    [['3400', 5_000], ['1100', -5_000]],
    [['3800', 5_000], ['1100', -5_000]],
    [['1300', 5_000], ['3200', -5_000]],
  ]) must(w.post('2026-06-10', lines), JSON.stringify(lines));
  const one = velowerk({ at: '2026-08-20T09:00:00.000Z' });
  grant(one, { saldoRates: [{ rateBp: 530 }], saldoActivities: [{ ...ACTIVITIES[0], accounts: ['3400', '3200'] }] });
  must(one.post('2026-07-10', MOVE), 'one activity from July');
  assert.equal(one.post('2026-06-30', MOVE).error, ASKED, 'two until June');
});

test('an agent at ask: refused before a draft; the override is drafted, kept, booked once on approval with one row and one audit row', () => {
  const w = sold();
  const input = { date: '2026-06-10', source: 'manual', description: 'Muster', lines: legs(w), idempotencyKey: 'agent-move' };
  assert.equal(agent(w, 'post_entry', input).error, ASKED);
  assert.equal(count(w, 'agent_action'), 0);
  const drafted = agent(w, 'post_entry', { ...input, activityMove: 'untaxed', overrideReason: 'Abschluss' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(count(w, 'vat_activity_move'), 0);
  const done = must(w.call('approve_drafted_action', { actionId: drafted.actionId }));
  assert.deepEqual(w.store.db.prepare('SELECT entry_id e, workspace_id w, reason r FROM vat_activity_move').all().map((r) => ({ ...r })), [{ e: done.result.entryId, w: w.workspaceId, r: 'Abschluss' }]);
  assert.equal(count(w, 'audit_log', "action = 'activity_move_untaxed'"), 1);
  w.call('approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(count(w, 'vat_activity_move'), 1);
});

test('the setting is a person\'s: an agent\'s accept only waits for one', () => {
  const w = sold();
  const r = agent(w, 'settings_set', { key: 'vat.activity_move_without_code', value: 'accept', idempotencyKey: 's' });
  assert.deepEqual([r.drafted, r.reason], [true, 'person_only'], JSON.stringify(r));
  assert.equal(w.post('2026-06-10', MOVE).error, ASKED);
});

test('a stored draft: refused and still a draft; booked with the override it is the same entry', () => {
  const w = sold();
  const { entryId } = w.do('save_draft', { date: '2026-06-10', description: 'Muster', lines: legs(w) });
  assert.equal(send(w, legs(w), { entryId }).error, ASKED);
  assert.equal(count(w, 'journal_entry', `id = '${entryId}' AND status = 'draft'`), 1);
  assert.equal(must(send(w, legs(w), { entryId, activityMove: 'untaxed' })).entryId, entryId);
  assert.equal(count(w, 'vat_activity_move', `entry_id = '${entryId}'`), 1);
});

test('post_entries: only the move is refused; the schema of post_entry and compose_entry offers the field', () => {
  const w = sold();
  const item = (key, lines, more = {}) => ({ date: '2026-06-10', source: 'manual', description: 'Muster', lines, idempotencyKey: key, ...more });
  const plain = [{ account: w.acc('6500'), debit: 100 }, { account: w.acc('1020'), credit: 100 }];
  const r = w.call('post_entries', { items: [item('a', legs(w)), item('b', plain), item('c', legs(w), { activityMove: 'untaxed' })] });
  assert.deepEqual([r.okCount, r.refusedCount], [2, 1], JSON.stringify(r).slice(0, 400));
  for (const verb of ['post_entry', 'compose_entry']) assert.deepEqual(ACTIONS.find((a) => a.name === verb).inputSchema.properties.activityMove.enum, ['untaxed']);
});

test('a schedule that hits the refusal books nothing and says so in Pendenzen', async () => {
  const { runDauerbuchungenStep, scheduleRunNotes } = await import('../../dist/core/ledger/vorlageSchedule.js');
  const { makeContext } = await import('../../dist/core/context.js');
  const { createScheduler } = await import('../../dist/api/scheduler.js');
  assert.equal(typeof runDauerbuchungenStep, 'function');
  const w = sold();
  const saved = w.do('set_bank_standard', { scope: 'manual', label: 'Umbuchung', legs: [{ accountId: w.acc('3400'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Umsatz' } }, { accountId: w.acc('3200'), taxCode: null, side: 'credit', amount: { kind: 'rest' } }] });
  // Since the repair a schedule that would be refused is refused when it is set: it is set while the book accepts such moves.
  w.do('settings_set', { key: 'vat.activity_move_without_code', value: 'accept' });
  must(w.try('set_vorlage_schedule', { vorlageId: saved.standard.id, every: 'month', anchorDay: 15, start: '2026-06-01', mode: 'post', asks: { 0: 200_000 } }));
  w.do('settings_set', { key: 'vat.activity_move_without_code', value: 'ask' });
  const before = count(w, 'journal_entry');
  createScheduler(w.deps('system'), { listWorkspaceIds: () => [w.workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false, autobook: false, recurringInvoices: false }).autopilotTickOnce(w.workspaceId);
  assert.equal(count(w, 'journal_entry'), before);
  const d = w.deps('studio');
  assert.deepEqual(scheduleRunNotes(makeContext(d.store, { workspaceId: w.workspaceId, actor: 'studio', clock: d.clock, ids: d.ids })).map((n) => [n.outcome, n.reason]), [['skipped', ASKED]]);
});

test('another workspace in the same file: its turnover never reaches taxCodes, its accounts are unknown', () => {
  const w = sold();
  const other = velowerk({ store: w.store, ids: w.ids });
  other.invoice([['3400', 100_000, 'UST26']]);
  assert.deepEqual(w.post('2026-06-10', MOVE).taxCodes, ['UST81']);
  assert.deepEqual(other.post('2026-06-10', MOVE).taxCodes, ['UST26']);
  assert.notEqual(send(w, legs(other)).ok, true);
});

test('overrideReason: bookAgain and activityMove share it without harm; one over 500 characters is refused and books nothing', () => {
  const w = sold();
  must(send(w, legs(w), { activityMove: 'untaxed', bookAgain: true, overrideReason: 'Beides' }));
  const before = count(w, 'journal_entry');
  assert.equal(send(w, legs(w), { activityMove: 'untaxed', overrideReason: 'x'.repeat(501) }).error, 'invalid_input');
  assert.equal(count(w, 'journal_entry'), before);
});

test('a book made before the table existed gets it on opening with its two guards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'critic-v5-'));
  try {
    const path = join(dir, 'old.sqlite');
    const store = new SqliteStore({ location: path, clock: fixedClock('2026-01-05T08:00:00.000Z') });
    const w = sold({ store });
    w.store.db.exec('DROP TABLE vat_activity_move');
    store.close();
    w.store = new SqliteStore({ location: path, clock: fixedClock('2026-06-20T09:00:00.000Z') });
    assert.equal(count(w, 'sqlite_master', "name LIKE 'vat_activity_move%'"), 3);
    const again = new SqliteStore({ location: path, clock: fixedClock('2026-06-20T09:00:00.000Z') });
    assert.equal(again.db.prepare('SELECT COUNT(*) n FROM vat_activity_move').get().n, 0);
    again.close();
    w.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outside the story, as built: a move coded on the side it leaves only is not asked, and its turnover leaves the return', () => {
  const w = sold();
  must(w.post('2026-06-10', [['3400', 200_000, 'UST81'], ['2200', 16_200], ['3200', -216_200]]));
  assert.equal(w.payable(H1), 0);
});
