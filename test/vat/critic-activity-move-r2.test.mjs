// @ts-nocheck
/** Critic of V5 (A06 US-A06.8), round 2, by a non-author. Invented books. A test whose name starts with PINNED was red until its repair. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { fixedClock } from '../../dist/core/clock.js';
import { H1, must, velowerk } from './velowerk-world.mjs';
import { call } from '../konzern/fixture.mjs';
import { icWorld, companyKey, post, entryCount, accountId, STUDIO } from '../konzern/k2-fixture.mjs';

const ASKED = 'activity_move_needs_code';
const sold = (options, extra) => {
  const w = velowerk(options, extra);
  w.invoice([['3400', 200_000]]);
  return w;
};
const send = (w, lines, more = {}) => w.try('post_entry', { date: '2026-06-10', source: 'manual', description: 'Muster', lines, ...more });
const stored = (w, entryId) =>
  w.store.db
    .prepare('SELECT account_id, debit_minor, credit_minor, base_debit_minor, base_credit_minor, currency, fx_rate, tax_code, tax_base_minor, tax_amount_minor, supply_date, cost_center_id, project_id, ic_partner_company FROM journal_line WHERE entry_id = ? ORDER BY rowid')
    .all(entryId)
    .map((r) => ({ ...r }));
const uncoded = (w) => [{ account: w.acc('3400'), debit: 200_000 }, { account: w.acc('3200'), credit: 200_000 }];
/** The answer is the caller's entry plus the code, and both forms book the same rows and the same return. */
const sameEntry = (make, more = {}) => {
  const run = (own) => {
    const { w, lines } = make();
    const asked = send(w, lines, { ...more, idempotencyKey: 'same' });
    assert.equal(asked.error, ASKED, JSON.stringify(asked).slice(0, 300));
    const coded = lines.map((l, i) => (i < 2 ? { ...l, taxCode: 'UST81' } : l));
    assert.deepEqual(asked.tagged, coded);
    const { entryId } = must(send(w, own ? coded : asked.tagged, { ...more, idempotencyKey: 'same' }));
    const ret = w.ret(H1);
    return { rows: stored(w, entryId), ret: ret.ok ? [w.payable(H1), w.acts(H1)] : ret.error };
  };
  const answered = run(false);
  assert.deepEqual(answered, run(true));
  return answered;
};

test('tagged keeps cost centre, project and supply day of every line, beside a coded and an uncoded line, in francs and in euro', () => {
  const make = () => {
    const w = sold();
    w.do('settings_set', { key: 'ledger.project_on_line', value: 'on' });
    const cc = w.do('create_cost_center', { code: '10', name: 'Werkstatt' });
    const costCenter = cc.costCenterId ?? cc.costCenter?.id ?? cc.id;
    const project = w.do('project_create', { name: 'Muster', contactId: w.customer }).project.id;
    const [a, b] = uncoded(w);
    return {
      w,
      lines: [
        { ...a, supplyDate: '2026-05-02', costCenter, project },
        { ...b, supplyDate: '2026-05-02', project },
        { account: w.acc('3400'), credit: 10_000, taxCode: 'UST81', supplyDate: '2026-05-03', costCenter },
        { account: w.acc('2200'), credit: 810 },
        { account: w.acc('6500'), debit: 500, costCenter, project },
        { account: w.acc('1020'), debit: 10_310 },
      ],
    };
  };
  const { rows } = sameEntry(make);
  assert.deepEqual(rows.map((r) => [r.supply_date, r.cost_center_id !== null, r.project_id !== null]), [['2026-05-02', true, true], ['2026-05-02', false, true], ['2026-05-03', true, false], [null, false, false], [null, true, true], [null, false, false]]);
  const euro = sameEntry(make, { currency: 'EUR', fxRate: '0.95' });
  assert.deepEqual([euro.rows[0].currency, euro.rows[0].base_debit_minor, euro.rows[0].tax_amount_minor], ['EUR', 190_000, rows[0].tax_amount_minor]);
});

test('tagged keeps the partner of a Konzernkonto line beside the move', () => {
  const w = icWorld();
  const seat = STUDIO(w.deps);
  const go = (verb, input) => must(call(seat, verb, { workspaceId: w.P, ...input }), verb);
  go('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, idempotencyKey: 'cfg', saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: [{ activityId: 'r', name: 'Reparatur', activityCode: '00123', rateBp: 530, accounts: ['3400'] }, { activityId: 'h', name: 'Handel', activityCode: '00456', rateBp: 210, accounts: ['3200'] }] });
  const acc = (n) => accountId(w.deps, w.P, n);
  const book = (lines, key) => call(seat, 'post_entry', { workspaceId: w.P, date: '2026-07-02', source: 'manual', description: 'Muster', lines, idempotencyKey: key });
  must(book([{ account: acc('1020'), debit: 108_100 }, { account: acc('3400'), credit: 100_000, taxCode: 'UST81' }, { account: acc('2200'), credit: 8_100 }], 'sale'));
  const lines = [{ account: acc('3400'), debit: 50_000 }, { account: acc('3200'), credit: 50_000 }, { account: acc('1140'), debit: 700, partner: w.S }, { account: acc('1020'), credit: 700 }];
  const asked = book(lines, 'move');
  assert.equal(asked.error, ASKED, JSON.stringify(asked).slice(0, 300));
  assert.deepEqual(asked.tagged, lines.map((l, i) => (i < 2 ? { ...l, taxCode: 'UST81' } : l)));
  const { entryId } = must(book(asked.tagged, 'move'));
  assert.deepEqual(w.deps.store.db.prepare('SELECT ic_partner_company p FROM journal_line WHERE entry_id = ? ORDER BY rowid').all(entryId).map((r) => r.p), [null, null, w.S, null]);
});

test('PINNED (low, repaired since) tagged drops the stated taxAmount of a coded line beside the move: the entry entered gross is refused when sent as answered', () => {
  // A gross amount whose split differs by one Rappen from the tax on its net.
  let gross = 10_000;
  const tax = (g) => Math.round((g * 81) / 1081);
  while (Math.round(((gross - tax(gross)) * 81) / 1000) === tax(gross)) gross += 1;
  const t = tax(gross);
  const w = sold();
  const lines = [...uncoded(w), { account: w.acc('1020'), debit: gross }, { account: w.acc('3400'), credit: gross - t, taxCode: 'UST81', taxBase: gross - t, taxAmount: t }, { account: w.acc('2200'), credit: t }];
  const asked = send(w, lines);
  assert.equal(asked.error, ASKED, JSON.stringify(asked));
  assert.notEqual(asked.tagged, null);
  const own = velowerk();
  own.invoice([['3400', 200_000]]);
  must(send(own, lines.map((l, i) => ({ ...l, account: own.acc(['3400', '3200', '1020', '3400', '2200'][i]), ...(i < 2 ? { taxCode: 'UST81' } : {}) }))), 'the caller\'s own lines plus the code');
  const sent = send(w, asked.tagged);
  assert.equal(sent.ok, true, JSON.stringify(sent));
});

const vorlageOf = (w) => w.do('set_bank_standard', { scope: 'manual', label: 'Umbuchung', legs: [{ accountId: w.acc('3400'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Umsatz' } }, { accountId: w.acc('3200'), taxCode: null, side: 'credit', amount: { kind: 'rest' } }] }).standard.id;
const tick = (deps, workspaceId) => createScheduler(deps, { listWorkspaceIds: () => [workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false, autobook: false, recurringInvoices: false }).autopilotTickOnce(workspaceId);

test('a Vorlage: compose_entry, the set-up of a schedule and its run say what post_entry says, under ask, accept and untaxed', () => {
  const w = sold();
  const id = vorlageOf(w);
  const template = { standardId: id, asks: { 0: 200_000 } };
  const compose = (more = {}) => must(w.call('compose_entry', { mode: 'expand', date: '2026-06-10', template, ...more })).verdict;
  const plan = { vorlageId: id, every: 'month', anchorDay: 15, start: '2026-06-01', mode: 'post', asks: { 0: 200_000 } };
  assert.deepEqual([compose().error, compose({ activityMove: 'untaxed' }).ok, compose({ activityMove: 'nein' }).error], [ASKED, true, 'invalid_input']);
  assert.equal(w.try('set_vorlage_schedule', plan).error, ASKED);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) n FROM vorlage_schedule').get().n, 0);
  w.do('settings_set', { key: 'vat.activity_move_without_code', value: 'accept' });
  assert.equal(compose().ok, true);
  w.do('set_vorlage_schedule', plan);
  const before = w.store.db.prepare('SELECT COUNT(*) n FROM journal_entry').get().n;
  tick(w.deps('system'), w.workspaceId);
  assert.deepEqual(w.store.db.prepare('SELECT outcome o, reason r FROM vorlage_schedule_run').all().map((r) => [r.o, r.r]), [['posted', null]]);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) n FROM journal_entry').get().n, before + 1);
});

test('a schedule set while moves were accepted books nothing once the setting asks: the run is skipped with the reason', () => {
  for (const mode of ['post', 'propose']) {
    const w = sold();
    const id = vorlageOf(w);
    w.do('settings_set', { key: 'vat.activity_move_without_code', value: 'accept' });
    w.do('set_vorlage_schedule', { vorlageId: id, every: 'month', anchorDay: 15, start: '2026-06-01', mode, asks: { 0: 200_000 } });
    w.do('settings_set', { key: 'vat.activity_move_without_code', value: 'ask' });
    const count = () => w.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM agent_action) n').get().n;
    const before = count();
    tick(w.deps('system'), w.workspaceId);
    assert.equal(count(), before);
    assert.deepEqual(w.store.db.prepare('SELECT outcome o, reason r FROM vorlage_schedule_run').all().map((r) => [r.o, r.r]), [['skipped', ASKED]], mode);
  }
});

test('Konzernkonto rules and a Vorlage: set-up, preview and run refuse exactly where post_entry refuses, and pass where it passes', () => {
  const cases = [
    ['group.ic_manual_posting', 'allow'],
    ['group.ic_manual_posting', 'warn'],
    ['group.ic_manual_posting', 'refuse'],
    ['group.ic_partner_on_line', 'warn'],
    ['group.ic_partner_on_line', 'require'],
  ];
  for (const [key, value] of cases) {
    for (const mode of ['post', 'propose']) {
      const w = icWorld();
      const at = { ...w.deps, clock: fixedClock('2026-07-20T09:00:00.000Z') };
      const go = (verb, input) => call(STUDIO(at), verb, { workspaceId: w.P, ...input });
      const legs = [{ accountId: accountId(w.deps, w.P, '1140'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Betrag' } }, { accountId: accountId(w.deps, w.P, '3400'), taxCode: null, side: 'credit', amount: { kind: 'rest' } }];
      const id = must(go('set_bank_standard', { scope: 'manual', label: 'Verrechnung', legs, idempotencyKey: 'v' })).standard.id;
      const plan = { vorlageId: id, every: 'month', anchorDay: 15, start: '2026-07-01', mode, asks: { 0: 10_000 } };
      const template = { standardId: id, asks: { 0: 10_000 } };
      must(go('set_vorlage_schedule', { ...plan, idempotencyKey: 's1' }));
      companyKey(w.deps, w.P, key, value);
      tick({ ...at, actor: 'system' }, w.P);
      const run = w.deps.store.db.prepare('SELECT outcome o, reason r FROM vorlage_schedule_run').all().map((r) => [r.o, r.r]);
      const verdict = must(go('compose_entry', { mode: 'expand', date: '2026-07-15', template })).verdict;
      const setUp = go('set_vorlage_schedule', { ...plan, idempotencyKey: 's2' });
      const posted = go('post_entry', { date: '2026-07-15', source: 'manual', template, idempotencyKey: 'p' });
      const label = `${key}=${value} ${mode}`;
      assert.deepEqual([verdict.error, setUp.error], [posted.error, posted.error], label);
      assert.deepEqual(run, [posted.ok ? [mode === 'post' ? 'posted' : 'proposed', null] : ['skipped', posted.error]], label);
      assert.equal(posted.ok, value !== 'refuse' && value !== 'require', label);
    }
  }
});

test('a backup restored as a new book carries the override row on the copy\'s own entry, append-only; the original keeps its one', () => {
  const w = sold();
  const { entryId } = must(send(w, uncoded(w), { activityMove: 'untaxed', overrideReason: 'Abschluss' }));
  const rows = (ws) => w.store.db.prepare('SELECT * FROM vat_activity_move WHERE workspace_id = ?').all(ws).map((r) => ({ ...r }));
  const [original] = rows(w.workspaceId);
  const dir = mkdtempSync(join(tmpdir(), 'critic-v5r2-'));
  try {
    const deps = { ...w.deps(), backupDir: dir, embedder: true };
    const backup = must(getAction('create_backup').run(deps, { workspaceId: w.workspaceId, idempotencyKey: 'b' }), 'create_backup');
    must(getAction('verify_backup').run(deps, { source: backup.artifactRef }), 'verify_backup');
    const copy = must(getAction('restore_backup').run(deps, { source: backup.artifactRef, newWorkspaceName: 'Velowerk Kopie', confirmed: true }), 'restore_backup').workspaceId;
    const [row, ...rest] = rows(copy);
    assert.equal(rest.length, 0);
    assert.notEqual(row.entry_id, entryId);
    assert.deepEqual({ ...w.store.db.prepare('SELECT workspace_id w, date d, status s FROM journal_entry WHERE id = ?').get(row.entry_id) }, { w: copy, d: '2026-06-10', s: 'posted' });
    assert.deepEqual([row.moves, row.reason, row.actor, row.recorded_at], [original.moves, original.reason, original.actor, original.recorded_at]);
    assert.deepEqual(rows(w.workspaceId), [original]);
    assert.throws(() => w.store.db.prepare('DELETE FROM vat_activity_move WHERE entry_id = ?').run(row.entry_id), /append_only/);
    assert.throws(() => w.store.db.prepare("UPDATE vat_activity_move SET reason = 'x' WHERE entry_id = ?").run(row.entry_id), /append_only/);
    const ret = must(getAction('vat_return').run(w.deps(), { workspaceId: copy, ...H1 }));
    assert.equal(ret.payableMinor - ret.creditMinor, w.payable(H1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
