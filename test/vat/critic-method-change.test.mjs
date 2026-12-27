/**
 * A05 US-A05.9 and US-A05.11, the independent critic of commit 6e740630c (24.12.2026). Driven through the registry against the real
 * engine, invented data only. What held is green; what is broken is a `todo` that states the expected answer
 * (docs/specs/critic/A05-vat-method-change-critic.md).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixedClock } from '../../dist/core/clock.js';

let n = 0;
const key = () => `cmc-${(n += 1)}`;
const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
const saldo = (rateBp = 620, more = {}) => ({ method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp }], saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp, accounts: ['3200'] }], ...more });
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
const H2_25 = { periodStart: '2025-07-01', periodEnd: '2025-12-31' };
const TABLES = ['vat_method_era', 'vat_saldo_generation', 'vat_saldo_generation_rate', 'vat_saldo_activity', 'vat_saldo_activity_account', 'vat_method_correction'];

function book(config, { deps = freshDeps(), name = 'Muster Velos GmbH' } = {}) {
  deps.actor = 'studio';
  const b = { deps, at: (day) => (deps.clock = fixedClock(`${day}T09:00:00.000Z`)) };
  b.at('2026-05-20');
  const { workspaceId } = mintWorkspace(deps, name, key());
  const { db } = deps.store;
  b.run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  b.must = (verb, input) => {
    const r = b.run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  const accounts = b.must('list_accounts').accounts;
  const acc = (number) => accounts.find((a) => a.number === number).id;
  b.sale = (date, net = 1000000) => {
    const tax = Math.round(net * 0.081);
    return b.run('post_entry', { date, source: 'manual', lines: [{ account: acc('1100'), debit: net + tax }, { account: acc('3200'), credit: net, taxCode: 'UST81', supplyDate: date }, { account: acc('2200'), credit: tax }] });
  };
  b.owed = (p) => ((r) => (r.ok ? r.payableMinor - r.creditMinor : r.error))(b.run('vat_return', p));
  b.approvals = () => b.must('vat_saldo_generations').generations.map((g) => [g.validFrom, g.validTo, g.rates[0].rateBp]);
  b.dump = () => JSON.stringify([db.prepare('SELECT vat_method, vat_accounting, vat_registered FROM workspace WHERE id = ?').get(workspaceId), ...TABLES.map((t) => db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId))]);
  b.corrections = () => db.prepare('SELECT id, reason, replaced_json, recorded_at FROM vat_method_correction WHERE workspace_id = ? ORDER BY rowid').all(workspaceId).map((r) => JSON.stringify(r));
  b.must('vat_configure', config);
  return b;
}

function random(seed) {
  let s = seed;
  return (max) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % max;
  };
}

test('random books through both verbs: a filed return never moves, a refusal writes nothing, no unasked move, one approval a day, corrections only grow', () => {
  let saved = 0;
  let filings = 0;
  const halves = [2025, 2026, 2027].flatMap((y) => [{ periodStart: `${y}-01-01`, periodEnd: `${y}-06-30` }, { periodStart: `${y}-07-01`, periodEnd: `${y}-12-31` }]);
  for (let seed = 1; seed <= 25; seed += 1) {
    const r = random(seed * 7919);
    const b = book([EFF, saldo()][r(2)]);
    const other = book(saldo(), { deps: b.deps, name: 'Zweites Beispiel GmbH' });
    const untouched = other.dump();
    const filed = [];
    const sold = [];
    let today = '2026-05-20';
    for (let step = 0; step < 16; step += 1) {
      const label = `seed ${seed} step ${step}`;
      const roll = r(8);
      if (roll === 0) {
        const day = `${2025 + r(3)}-${['02', '05', '08', '11'][r(4)]}-10`;
        if (b.sale(day, 10000 * (1 + r(90)) + r(97)).ok) sold.push(day);
        continue;
      }
      if (roll === 1) {
        today = today < '2026-08-20' ? '2026-08-20' : '2027-02-20';
        b.at(today);
        const listed = b.run('vat_periods', { year: today.slice(0, 4) === '2027' ? '2026' : ['2025', '2026'][r(2)] });
        const next = listed.ok ? listed.periods.find((p) => !p.filed && p.periodEnd < today) : undefined;
        if (next !== undefined && b.run('vat_mark_filed', { period: next.label }).ok) {
          const span = { periodStart: next.periodStart, periodEnd: next.periodEnd };
          filed.push([span, b.owed(span)]);
          filings += 1;
        }
        continue;
      }
      const target = [EFF, NONE, saldo(620), saldo(530), { ...EFF, timing: 'ist' }][r(5)];
      const how = r(4);
      const starts = ['start', '2025-01-01', '2026-01-01', '2027-01-01'];
      const input = {
        ...target,
        ...(how === 0 ? { methodChange: { validFrom: starts[1 + r(3)] } } : {}),
        ...(how === 1 ? { methodCorrection: { reason: 'Falsch erfasst', validFrom: starts[r(4)] } } : {}),
        ...(target.method === 'saldo' && how > 1 && r(3) === 0 ? { saldoGrant: { validFrom: ['2026-07-01', '2027-01-01'][r(2)] } } : {}),
      };
      const [before, kept, figures] = [b.dump(), b.corrections(), halves.map(b.owed)];
      const viaSetup = how === 3 && input.saldoGrant === undefined;
      const res = viaSetup ? b.run('set_vat_method', { vatMethod: target.method, vatAccounting: target.timing }) : b.run('vat_configure', input);
      if (!res.ok) {
        assert.equal(b.dump(), before, `${label}: ${res.error} wrote something`);
        continue;
      }
      saved += 1;
      for (const [span, figure] of filed) assert.equal(b.owed(span), figure, `${label}: the filed ${span.periodStart} moved`);
      const list = b.approvals();
      list.forEach(([start, end], i) => {
        assert.ok(end === null || end >= start, `${label}: ${JSON.stringify(list)}`);
        if (i > 0) assert.ok(list[i - 1][1] !== null && list[i - 1][1] < start, `${label}: two approvals on ${start}`);
      });
      assert.deepEqual(b.corrections().slice(0, kept.length), kept, `${label}: a correction on record changed`);
      if (input.methodChange === undefined && input.methodCorrection === undefined && input.saldoGrant === undefined) {
        halves.forEach((p, i) => {
          if (typeof figures[i] === 'number' && sold.some((d) => d >= p.periodStart && d <= p.periodEnd)) assert.equal(b.owed(p), figures[i], `${label}: ${p.periodStart} moved without a question`);
        });
      }
      assert.equal(other.dump(), untouched, `${label}: another company changed`);
    }
  }
  assert.ok(saved > 60 && filings > 10, `${saved} saves, ${filings} filings: the histories are thin`);
});

test('one correction is one row and one audit line; its key for another request is refused', () => {
  const b = book(EFF);
  b.sale('2026-02-10');
  const input = saldo(620, { methodCorrection: { reason: 'War Saldo' }, idempotencyKey: 'cmc-same' });
  assert.deepEqual(b.must('vat_configure', input), b.must('vat_configure', input));
  assert.equal(b.run('vat_configure', { ...EFF, methodCorrection: { reason: 'Anders' }, idempotencyKey: 'cmc-same' }).error, 'idempotency_key_conflict');
  assert.deepEqual([b.corrections().length, b.owed(H1)], [1, 67022]);
  assert.equal(b.deps.store.db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE entity_kind = 'vat_method_correction'").get().c, 1);
});

test('a switch inside a year (MWSTV Art. 81 Abs. 2) that never happened is put right, and what it replaced is kept', () => {
  const b = book(saldo());
  b.sale('2026-02-10');
  b.sale('2026-08-10');
  b.must('vat_configure', saldo(530, { saldoGrant: { validFrom: '2026-07-01' } }));
  b.must('vat_configure', { ...EFF, methodChange: { validFrom: '2026-07-01', basis: 'mwstv_81_2' } });
  b.must('vat_configure', saldo(620, { methodCorrection: { reason: 'Nie gewechselt', validFrom: '2026-07-01' } }));
  assert.deepEqual([b.approvals(), b.owed(H1), b.owed({ periodStart: '2026-07-01', periodEnd: '2026-12-31' })], [[['0001-01-01', null, 620]], 67022, 67022]);
  assert.equal(JSON.parse(JSON.parse(b.corrections().at(-1)).replaced_json).approvals[0].rates[0].rateBp, 530);
});

// --- were broken at 6e740630c, repaired in 0f8c53559 ---

test('F1: a correction beside a later saldoGrant leaves no Saldo day without an approval, also while Saldo is open', () => {
  const b = book(EFF);
  b.sale('2025-08-10');
  b.must('vat_configure', saldo(620, { methodChange: { validFrom: '2026-01-01' } }));
  assert.equal(b.owed(H2_25), 81000);
  const r = b.run('vat_configure', saldo(530, { methodCorrection: { reason: 'War Saldo ab Beginn', validFrom: 'start' }, saldoGrant: { validFrom: '2026-07-01' } }));
  // Refused as it is without an open approval, or every Saldo day governed.
  if (r.ok) assert.equal(typeof b.owed(H2_25), 'number', `${b.owed(H2_25)}, ${JSON.stringify(b.approvals())}`);
  else assert.equal(b.owed(H2_25), 81000);
});

test('F1: the same for a first approval, by a correction and by a dated change', () => {
  for (const how of [{ methodCorrection: { reason: 'War Saldo' } }, { methodChange: { validFrom: '2026-01-01' } }]) {
    const b = book(EFF);
    b.sale('2026-02-10');
    b.run('vat_configure', saldo(620, { ...how, saldoGrant: { validFrom: '2026-07-01' } }));
    assert.equal(typeof b.owed(H1), 'number', `${JSON.stringify(how)}: ${b.owed(H1)}`);
    assert.equal(b.sale('2026-03-10').ok, true);
  }
});

test('F2: other rates beside a dated change count from that day, or are refused, also before anything is booked', () => {
  const b = book(saldo());
  const r = b.run('vat_configure', saldo(530, { methodChange: { validFrom: '2027-01-01' } }));
  assert.ok(!r.ok || b.approvals()[0][2] === 620, JSON.stringify(b.approvals()));
});

test('F7: under `accept` an undated change beside a later saldoGrant leaves no day with booked VAT without an approval', { todo: 'F7, LOW: ok: true, and H1/2026 goes from 810.00 to needs_vat_config; only with the setting on accept' }, () => {
  const b = book(EFF);
  b.sale('2026-02-10');
  b.must('settings_set', { key: 'vat.undated_method_change', value: 'accept' });
  b.run('vat_configure', saldo(620, { saldoGrant: { validFrom: '2026-07-01' } }));
  assert.equal(typeof b.owed(H1), 'number', String(b.owed(H1)));
});

// Sixth look, 24.12.2026, E1: the refusal the Studio words as «new rates» comes without any new rate.
test('E1: a moved Ertragskonto beside a dated change is refused with every rate as on record, and goes through once the Tätigkeit is as before', () => {
  const ist = (accounts) => saldo(620, { timing: 'ist', saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts }] });
  const b = book(ist(['3200']));
  b.sale('2026-02-10');
  const change = { timing: 'soll', methodChange: { validFrom: '2027-01-01' } };
  const r = b.run('vat_configure', { ...ist(['3200', '3400']), ...change });
  assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'methodChange']);
  assert.equal(b.run('vat_configure', { ...ist(['3200']), ...change }).ok, true);
  assert.equal(b.run('vat_configure', { ...ist(['3200', '3400']), timing: 'soll' }).error, 'saldo_generation_change_unstated');
});

// Seventh look, 24.12.2026: the two steps the sentence `ratesApart` names («the change with the rates and Tätigkeiten on record, then the new ones»).
test('E1: what the sentence says to do works for every kind of new approval, after a day and after a correction', () => {
  const two = (accounts, more = {}) => saldo(620, { timing: 'ist', saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts }], ...more });
  const was = two(['3200']);
  const kinds = {
    account: two(['3200', '3400']),
    moved: two(['3400']),
    added: { ...was, saldoActivities: [...was.saldoActivities, { activityId: 'werkstatt', name: 'Werkstatt', rateBp: 620, accounts: ['3400'] }] },
    removed: { ...was, saldoActivities: [] },
    rates: { ...was, saldoRates: [{ rateBp: 620 }, { rateBp: 530 }], saldoActivities: [...was.saldoActivities, { activityId: 'werkstatt', name: 'Werkstatt', rateBp: 530, accounts: ['3400'] }] },
  };
  const day = { methodChange: { validFrom: '2027-01-01' } };
  const wrong = { methodCorrection: { reason: 'Falsch erfasst', validFrom: 'start' } };
  for (const [name, wanted] of Object.entries(kinds)) {
    for (const [how, answer, extra] of [['day', day, {}], ['correction', wrong, { saldoGrant: { validFrom: '2026-07-01' } }]]) {
      for (const then of [{ saldoGrant: { validFrom: '2026-07-01' } }, { saldoGrant: { validFrom: '2027-07-01' } }, { saldoCorrection: true }]) {
        const b = book(was);
        b.sale('2026-02-10');
        const said = `${name}, ${how}, ${JSON.stringify(then)}`;
        const refused = b.run('vat_configure', { ...wanted, timing: 'soll', ...answer, ...extra });
        assert.deepEqual([refused.error, ['methodChange', 'saldoGrant'].includes(refused.field)], ['invalid_input', true], said);
        // The first step: only the timing, everything else as on record.
        assert.equal(b.run('vat_configure', { ...was, timing: 'soll' }).error, 'vat_method_change_needs_day', said);
        b.must('vat_configure', { ...was, timing: 'soll', ...answer });
        // The second: the new ones, and the question of the approval.
        assert.equal(b.run('vat_configure', { ...wanted, timing: 'soll' }).error, 'saldo_generation_change_unstated', said);
        b.must('vat_configure', { ...wanted, timing: 'soll', ...then });
        const open = b.must('vat_saldo_generations').generations.find((g) => g.validTo === null);
        assert.deepEqual(open.activities.map((a) => [a.activityId, a.accounts.map((x) => x.number)]), wanted.saldoActivities.map((a) => [a.activityId, a.accounts]), said);
        // Saved again as it stands, nothing is asked.
        b.must('vat_configure', { ...wanted, timing: 'soll' });
      }
    }
  }
});
