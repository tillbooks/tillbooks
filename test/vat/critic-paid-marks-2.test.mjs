/**
 * Third look of the independent critic, 24.12.2026: `vat_mark_paid {paid: false}` at 7988e953b (A07 US-A07.14) and the day of a change of
 * only the registration at ed7eee8ef (A05 US-A05.9). Invented data only. What held is green; what is broken is a `todo` with its
 * finding (docs/specs/critic/A05-vat-method-change-critic.md, «Third look»; the last part: «Fourth look», at 08f1f2998).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { monthsOfVatPeriod } from '../../dist/core/vat/abrechnung.js';
import { vatRegisteredOn } from '../../dist/core/vat/needsTaxCode.js';
import { paidCover, paidWords, periodsOfYear, standingWords, wordsOn } from '../../dist/core/vat/paidWords.js';
import { methodOn } from '../../dist/core/vat/saldoGenerations.js';
import { must, world } from './paid-world.mjs';

let n = 0;
const key = () => `cp2-${(n += 1)}`;
const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }] };
const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const configure = (w, input) => w.call('vat_configure', { idempotencyKey: key(), ...input });
const correct = (w, method) => must(configure(w, { ...(method === 'saldo' ? SALDO : EFF), methodCorrection: { reason: 'Falsch erfasst', validFrom: 'start' } }));
const rhythm = (w, to) => w.call('vat_filing_rhythm_set', { rhythm: to, validFrom: '2025-01-01', idempotencyKey: key() });
const last = (method, more = {}) => world({ created: '2025-01-05T08:00:00.000Z', method, ...more });
const periods = (w) => must(w.call('vat_periods', { year: '2025', withPaid: true })).periods;

function random(seed) {
  let s = seed;
  return (max) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % max;
  };
}

/** The rows that stand, worked out here and not by the engine. */
function standing(w) {
  const rows = w.rows();
  const back = new Set(rows.map((r) => r.withdraws));
  const undone = new Set(w.store.db.prepare('SELECT reverses_entry_id AS id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id IS NOT NULL').all(w.workspaceId).map((r) => r.id));
  return rows.filter((r) => r.action === 'paid' && !back.has(r.id) && !undone.has(r.entry_id));
}

test('random books over methods, rhythms and Stornos: «not paid» never fails, takes only words on its own months, repeats without a row, and touches no other company', () => {
  let backs = 0;
  let twice = 0;
  for (let seed = 1; seed <= 24; seed += 1) {
    const r = random(seed * 104729);
    let method = ['saldo', 'effektiv'][r(2)];
    const w = last(method);
    const other = last('effektiv', { store: w.store, ids: w.ids, name: 'Zweites Beispiel GmbH' });
    must(other.mark('2025-Q1'));
    const untouched = JSON.stringify(other.rows());
    ['02', '05', '08', '11'].forEach((m) => w.sale(`2025-${m}-10`, 100000 * (1 + r(9))));
    const named = [];
    for (let step = 0; step < 26; step += 1) {
      const at = `seed ${seed} step ${step}`;
      const roll = r(16);
      if (roll < 4) correct(w, (method = method === 'saldo' ? 'effektiv' : 'saldo'));
      else if (roll < 6) rhythm(w, ['annual', 'annual', 'statutory', 'monthly'][r(4)]);
      else if (roll < 12) {
        const all = periods(w);
        const asked = all.filter((p) => !p.payment.marked);
        const { label } = asked.at(-1 - r(Math.min(2, asked.length))) ?? all[0];
        const entryId = r(5) === 0 ? w.pay('2025-12-20', 100) : undefined;
        if (w.mark(label, { ...(entryId ? { entryId } : {}), ...(r(3) === 0 ? { older: all.map((p) => p.label).filter((l) => l < label) } : {}) }).ok && entryId) named.push(entryId);
      } else if (roll === 12 && named.length > 0) w.storno(named.pop(), '2025-12-21');
      else {
        const all = periods(w);
        const p = all[r(all.length)];
        const before = standing(w);
        const input = { paid: false, idempotencyKey: key() };
        const res = w.mark(p.label, input);
        if (!res.ok) {
          assert.equal(res.error, 'not_marked', at);
          assert.deepEqual([p.payment.marked, p.payment.statement, p.payment.saidFor], [false, null, undefined], at);
          continue;
        }
        const now = new Set(standing(w).map((x) => x.id));
        const gone = before.filter((x) => !now.has(x.id)).map((x) => x.period_label);
        const mine = monthsOfVatPeriod(p.label);
        for (const label of gone) {
          const its = monthsOfVatPeriod(label);
          assert.ok(mine.every((m) => its.includes(m)) || its.every((m) => mine.includes(m)), `${at}: ${label} is not on ${p.label}`);
        }
        assert.deepEqual(res.older, [...new Set(gone)].filter((l) => l !== p.label).sort(), at);
        assert.ok(!standing(w).some((x) => x.period_label === p.label), at);
        assert.equal(res.payment.marked, false, `${at}: still marked`);
        assert.notDeepEqual(periods(w).find((x) => x.label === p.label).payment, p.payment, `${at}: nothing changed`);
        const rows = w.rows().length;
        assert.deepEqual([w.mark(p.label, input), w.rows().length], [res, rows], at);
        backs += 1;
        twice += new Set(gone).size < gone.length ? 1 : 0;
      }
    }
    assert.equal(JSON.stringify(other.rows()), untouched, `seed ${seed}`);
  }
  assert.ok(backs > 40 && twice > 2, `${backs} taken back, ${twice} with two words of one label: the histories are thin`);
});

test('P6: a year said not to be paid is not marked afterwards, also with both halves marked before two corrections', () => {
  const w = last('saldo');
  w.sale('2025-02-10', 500000);
  w.sale('2025-08-10', 500000);
  must(w.mark('2025-H1'));
  must(w.mark('2025-H2'));
  must(rhythm(w, 'annual'));
  correct(w, 'effektiv');
  assert.equal(w.of('2025-Y').restMinor, 13978);
  must(w.mark('2025-Y'));
  correct(w, 'saldo');
  const res = must(w.mark('2025-Y', { paid: false }));
  assert.deepEqual([res.payment.marked, w.waiting()[0]], [false, '2025-Y']);
});

test('the word on the year goes and the one on its half stays: what was said for the half alone is not lost', () => {
  const w = last('saldo');
  w.sale('2025-02-10', 500000);
  w.sale('2025-08-10', 500000);
  must(w.mark('2025-H1'));
  must(rhythm(w, 'annual'));
  must(w.mark('2025-Y'));
  must(w.mark('2025-Y', { paid: false }));
  assert.deepEqual([w.of('2025-Y').marked, w.of('2025-Y').restMinor, w.of('2025-Y').saidFor.map((s) => s.period)], [false, 33511, ['2025-H1']]);
});

test('an agent only drafts «not paid»; approved after another correction it takes back both words, and the keys of the rows are no second key', () => {
  const w = last('saldo');
  w.sale('2025-02-10', 500000);
  must(rhythm(w, 'annual'));
  must(w.mark('2025-Y'));
  const rest = (verb, input, actor) => must(handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.deps(actor)).body);
  const { actionId, drafted } = rest('vat_mark_paid', { period: '2025-Y', paid: false }, 'agent');
  assert.deepEqual([drafted, w.rows().length], [true, 1]);
  correct(w, 'effektiv');
  const second = must(w.mark('2025-Y')).statementId;
  rest('approve_drafted_action', { actionId }, 'studio');
  assert.deepEqual([w.rows().map((r) => r.action), w.of('2025-Y').marked], [['paid', 'paid', 'withdrawn', 'withdrawn'], false]);
  const derived = w.rows().at(-1).idempotency_key;
  assert.ok(derived.endsWith(`#${second}`));
  assert.equal(w.mark('2025-Y', { idempotencyKey: derived }).error, 'idempotency_key_conflict');
  assert.throws(() => w.store.db.exec("UPDATE vat_paid_mark SET idempotency_key = 'x'"), /append_only/);
});

test('K1: a key somebody used that reads like the key of a further row is no unexpected error', () => {
  const w = last('saldo');
  w.sale('2025-02-10', 500000);
  must(rhythm(w, 'annual'));
  must(w.mark('2025-Y'));
  correct(w, 'effektiv');
  const { statementId } = must(w.mark('2025-Y'));
  correct(w, 'saldo');
  must(w.mark('2025-Y', { idempotencyKey: `cp2-back#${statementId}` }));
  assert.notEqual(w.mark('2025-Y', { paid: false, idempotencyKey: 'cp2-back' }).error, 'unexpected_error');
});

// --- the day of a change of only the registration ---

const accept = (w) => must(w.call('settings_set', { key: 'vat.method_without_registration', value: 'accept', idempotencyKey: key() }));
const YEARS = [2024, 2025, 2026, 2027, 2028, 2029, 2030];
const days = (w) => YEARS.map((y) => {
  const ctx = { store: w.store, workspaceId: w.workspaceId };
  const { method, timing } = methodOn(ctx, `${y}-06-01`);
  return `${method} ${timing} ${vatRegisteredOn(ctx, `${y}-06-01`)}`;
});

test('random configurations: a dated save leaves every day before it and counts from it on, whatever of method, timing and registration moves', () => {
  let only = 0;
  for (let seed = 1; seed <= 45; seed += 1) {
    const r = random(seed * 7907);
    const w = world();
    const other = world({ store: w.store, ids: w.ids, name: 'Zweites Beispiel GmbH' });
    accept(w);
    accept(other);
    must(configure(other, { ...EFF, registered: false, methodChange: { validFrom: '2027-01-01' } }));
    const beside = days(other);
    let from = 2025;
    let config = EFF;
    for (let step = 0; step < 6; step += 1) {
      const method = r(2) ? config.method : ['effektiv', 'saldo', 'none'][r(3)];
      const next = { method, timing: r(4) ? config.timing : ['soll', 'ist'][r(2)], registered: method !== 'none' && r(2) === 1, ...(method === 'saldo' ? { saldoRates: SALDO.saldoRates } : {}) };
      const year = (from += r(2));
      const before = days(w);
      const input = { ...next, methodChange: { validFrom: `${year}-01-01` }, idempotencyKey: key() };
      const res = configure(w, input);
      const at = `seed ${seed} step ${step}: ${JSON.stringify(res).slice(0, 200)}`;
      if (!res.ok) {
        assert.deepEqual(days(w), before, at);
        continue;
      }
      if (next.method === config.method && next.timing === config.timing && next.registered !== config.registered) only += 1;
      config = next;
      const wanted = YEARS.map((y, i) => (y < year ? before[i] : `${method} ${next.timing} ${next.registered}`));
      assert.deepEqual(days(w), wanted, at);
      const eras = () => JSON.stringify(w.store.db.prepare('SELECT * FROM vat_method_era ORDER BY workspace_id, valid_from').all());
      const kept = eras();
      assert.deepEqual([configure(w, input), eras()], [res, kept], at);
    }
    assert.deepEqual(days(other), beside, `seed ${seed}`);
  }
  assert.ok(only > 20, `${only} changes of only the registration: too few`);
});

test('leaving and coming back by the registration alone moves no figure, and never lands on a filed day', () => {
  const w = world();
  w.sale('2026-02-10', 1000000);
  w.file('2026-Q1');
  accept(w);
  const off = { ...EFF, registered: false };
  assert.equal(configure(w, { ...off, methodChange: { validFrom: '2026-01-01' } }).error, 'vat_method_change_filed');
  must(configure(w, { ...off, methodChange: { validFrom: '2027-01-01' } }));
  must(configure(w, { ...EFF, methodChange: { validFrom: '2028-01-01' } }));
  assert.deepEqual(days(w).map((d) => d.endsWith('true')), [true, true, true, false, true, true, true]);
  assert.equal(w.returned('2026-01-01', '2026-03-31'), 81000);
});

test('C1: a planned change of the registration taken back without a day leaves no day behind it', () => {
  const w = world();
  w.sale('2026-02-10', 1000000);
  accept(w);
  must(configure(w, { ...EFF, registered: false, methodChange: { validFrom: '2027-01-01' } }));
  must(configure(w, EFF));
  assert.equal(must(w.call('vat_config')).config.methodValidFrom, undefined);
  assert.equal(configure(w, SALDO).error, 'vat_method_change_needs_day');
});

test('C2: Saldo set without a rate, then registered from a day: the days before are governed or the save says so', { todo: 'C2, LOW: ok: true, H1/2026 stays at needs_vat_config; without the day the approval counts from the beginning' }, () => {
  const w = world({ method: 'none' });
  must(w.call('set_vat_method', { vatMethod: 'saldo', vatAccounting: 'soll', idempotencyKey: key() }));
  const res = configure(w, { ...SALDO, methodChange: { validFrom: '2027-01-01' } });
  if (!res.ok) return;
  w.sale('2026-02-10', 1000000);
  assert.equal(w.returned('2026-01-01', '2026-06-30'), 67022);
});

// --- fourth look: the take-back that chooses by the result, C1, and the one writer under `set_vat_method` ---

test('random books, every kind of label, all asked periods marked at once: only a whole that is not enough takes the words inside, and then all of them', () => {
  const LABELS = ['2025-Y', '2025-H1', '2025-H2', '2025-Q1', '2025-Q2', '2025-Q3', '2025-Q4'];
  const seen = { both: 0, foreign: 0 };
  for (let seed = 1; seed <= 30; seed += 1) {
    const r = random(seed * 7919 + 13);
    let method = ['saldo', 'effektiv'][r(2)];
    const w = last(method);
    const ctx = { store: w.store, workspaceId: w.workspaceId, clock: w.deps().clock };
    ['02', '05', '08', '11'].forEach((m) => w.sale(`2025-${m}-10`, 100000 * (1 + r(9))));
    for (let step = 0; step < 24; step += 1) {
      const at = `seed ${seed} step ${step}`;
      const roll = r(13);
      if (roll < 4) correct(w, (method = method === 'saldo' ? 'effektiv' : 'saldo'));
      else if (roll < 7) rhythm(w, ['annual', 'annual', 'statutory'][r(3)]);
      else if (roll < 10) periods(w).filter((p) => !p.payment.marked).forEach((p) => w.mark(p.label));
      else {
        const label = LABELS[r(LABELS.length)];
        const mine = monthsOfVatPeriod(label);
        const before = standingWords(ctx);
        const whole = before.filter((x) => mine.every((m) => monthsOfVatPeriod(x.label).includes(m)));
        const inside = before.filter((x) => !whole.includes(x) && monthsOfVatPeriod(x.label).every((m) => mine.includes(m)));
        const today = periodsOfYear(ctx, 2025).find((p) => p.label === label);
        const left = paidWords(ctx, before.filter((x) => !whole.includes(x)));
        const enough = wordsOn(paidWords(ctx), label).whole !== null && !(today ? paidCover(ctx, left, today).marked : wordsOn(left, label).full);
        const res = w.mark(label, { paid: false });
        if (whole.length + inside.length === 0) {
          assert.equal(res.error, 'not_marked', at);
          continue;
        }
        must(res, at);
        const now = new Set(standingWords(ctx).map((x) => x.id));
        assert.deepEqual(before.filter((x) => !now.has(x.id)).map((x) => x.id), before.filter((x) => whole.includes(x) || (!enough && inside.includes(x))).map((x) => x.id), at);
        if (today) assert.equal(w.of(label).marked, false, at);
        else assert.equal(wordsOn(paidWords(ctx), label).full, false, at);
        seen.both += whole.length > 0 && !enough && inside.length > 0 ? 1 : 0;
        seen.foreign += today ? 0 : 1;
      }
    }
  }
  assert.ok(seen.both > 3 && seen.foreign > 20, JSON.stringify(seen));
});

test('a year that is no period of today any more: words that fill its months go with the word on the year', () => {
  const w = last('saldo');
  w.sale('2025-02-10', 500000);
  must(w.mark('2025-H1'));
  must(w.mark('2025-H2'));
  must(rhythm(w, 'annual'));
  correct(w, 'effektiv');
  must(w.mark('2025-Y'));
  must(rhythm(w, 'statutory'));
  correct(w, 'saldo');
  const res = must(w.mark('2025-Y', { paid: false }));
  assert.deepEqual([res.payment, res.older, w.marked('2025-H1', '2025-H2')], [null, ['2025-H1', '2025-H2'], []]);
});

test('K2: a key TILL made for a further row, sent for the same wish later, is no unexpected error', () => {
  const w = last('saldo');
  w.sale('2025-02-10', 500000);
  must(rhythm(w, 'annual'));
  must(w.mark('2025-Y'));
  correct(w, 'effektiv');
  must(w.mark('2025-Y'));
  must(w.mark('2025-Y', { paid: false }));
  const made = w.rows().at(-1).idempotency_key;
  must(w.mark('2025-Y'));
  assert.notEqual(w.mark('2025-Y', { paid: false, idempotencyKey: made }).error, 'unexpected_error');
});

const row = (w) => ({ ...w.store.db.prepare('SELECT vat_method AS method, vat_accounting AS timing, vat_registered AS registered FROM workspace WHERE id = ?').get(w.workspaceId) });
const trace = (w) => w.store.db.prepare("SELECT object, before_json AS before, after_json AS after, change_set AS set_ FROM config_change WHERE workspace_id = ? AND object LIKE 'company.vat%' ORDER BY rowid").all(w.workspaceId);
const said = (v) => (v === null ? null : JSON.stringify(v));

test('random settings of method and registration: the row is what was said, the trace is exactly what moved, a registration alone moves no figure, and a filed return stays', () => {
  const seen = { flips: 0, set: 0, filed: 0 };
  for (let seed = 1; seed <= 40; seed += 1) {
    const r = random(seed * 6007);
    const w = world({ method: ['effektiv', 'saldo'][r(2)] });
    const other = world({ store: w.store, ids: w.ids, name: 'Zweites Beispiel GmbH' });
    const beside = JSON.stringify([row(other), trace(other)]);
    accept(w);
    w.sale('2026-02-10', 1000000);
    const filed = r(3) === 0;
    if (filed) w.file(row(w).method === 'saldo' ? '2026-H1' : '2026-Q1');
    seen.filed += filed ? 1 : 0;
    const figures = () => [w.returned('2026-01-01', '2026-03-31'), w.returned('2026-01-01', '2026-06-30')];
    for (let step = 0; step < 10; step += 1) {
      const [was, traced, sums, before] = [row(w), trace(w).length, figures(), days(w)];
      const at = `seed ${seed} step ${step}`;
      const setter = r(4) === 0;
      const flip = !setter && r(2) === 0;
      const method = flip ? was.method : ['effektiv', 'saldo', 'none'][r(3)];
      const next = { method, timing: flip ? was.timing : 'soll', registered: flip ? was.registered !== 1 : r(2) === 1 };
      const res = setter
        ? w.call('set_vat_method', { vatMethod: method, vatAccounting: next.timing })
        : configure(w, { ...next, ...(method === 'saldo' ? { saldoRates: SALDO.saldoRates } : {}), ...(!flip && r(2) ? { methodChange: { validFrom: `${2027 + r(3)}-01-01` } } : {}) });
      const now = row(w);
      const moved = [['company.vatMethod', said(was.method), said(now.method)], ['company.vatAccounting', said(was.timing), said(now.timing)], ['company.vatRegistered', said(was.registered === 1), said(now.registered === 1)]].filter(([, a, b]) => a !== b);
      const news = trace(w).slice(traced);
      assert.deepEqual(news.map((t) => [t.object, t.before, t.after]), moved, at);
      assert.ok(new Set(news.map((t) => t.set_)).size <= 1, at);
      if (filed) assert.deepEqual(figures(), sums, at);
      if (!res.ok) {
        assert.deepEqual([now, days(w)], [was, before], at);
        continue;
      }
      assert.deepEqual(now, { method, timing: next.timing, registered: setter ? was.registered : next.registered ? 1 : 0 }, at);
      const open = methodOn({ store: w.store, workspaceId: w.workspaceId }, '9999-12-31');
      assert.deepEqual([open.method, open.timing, open.registered], [now.method, now.timing, now.registered === 1], at);
      seen.set += setter ? 1 : 0;
      if (flip && method !== 'saldo') {
        const plain = (list) => list.map((d) => d.replace(/ (true|false)$/, ''));
        assert.deepEqual([figures(), plain(days(w))], [sums, plain(before)], at);
        seen.flips += 1;
      }
    }
    assert.equal(JSON.stringify([row(other), trace(other)]), beside, `seed ${seed}`);
  }
  assert.ok(seen.flips > 40 && seen.set > 30 && seen.filed > 5, JSON.stringify(seen));
});

test('M1: «no method» said with set_vat_method on a new company is kept, as vat_configure keeps it', () => {
  const w = world({ method: 'none' });
  must(w.call('set_vat_method', { vatMethod: 'none', vatAccounting: 'soll' }));
  assert.deepEqual([row(w).method, row(w).timing, trace(w).length], ['none', 'soll', 2]);
});

test('C3: the registration alone moves the day of no approval', { todo: 'C3, LOW, under accept only: the approval said from 2027 counts from the beginning, H1/2026 goes from needs_vat_config to 670.22' }, () => {
  const w = world({ method: 'none' });
  accept(w);
  must(configure(w, { ...SALDO, registered: false, saldoGrant: { validFrom: '2027-01-01' } }));
  must(configure(w, SALDO));
  assert.equal(w.call('vat_return', { periodStart: '2026-01-01', periodEnd: '2026-06-30' }).error, 'needs_vat_config');
});

// Fifth look, 24.12.2026, at 135786022.

test('M1 again: the same «no method» a second time writes nothing, the next method is free, and another company is untouched', () => {
  const w = world({ method: 'none' });
  const other = world({ store: w.store, ids: w.ids, method: 'none', name: 'Zweites Beispiel GmbH' });
  const audit = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?').get(w.workspaceId).n;
  must(w.call('set_vat_method', { vatMethod: 'none', vatAccounting: 'soll' }));
  const before = [trace(w).length, audit()];
  must(w.call('set_vat_method', { vatMethod: 'none', vatAccounting: 'soll' }));
  assert.deepEqual([trace(w).length, audit()], before);
  assert.deepEqual(trace(w).map((t) => [t.object, t.before, t.after]), [['company.vatMethod', null, '"none"'], ['company.vatAccounting', null, '"soll"']]);
  assert.equal(new Set(trace(w).map((t) => t.set_)).size, 1);
  assert.equal(row(other).method, null);
  must(configure(w, EFF));
  assert.equal(must(w.call('vat_config')).config.methodCorrections, undefined);
});

test('K2 again: a real retry still replays, before and after the word was said anew, and the key of a further row never does', () => {
  const w = last('saldo');
  w.sale('2025-02-10', 500000);
  must(rhythm(w, 'annual'));
  const first = must(w.mark('2025-Y', { idempotencyKey: 'said' }));
  correct(w, 'effektiv');
  must(w.mark('2025-Y'));
  const back = must(w.mark('2025-Y', { paid: false, idempotencyKey: 'back' }));
  const made = w.rows().at(-1).idempotency_key;
  assert.notEqual(made, 'back');
  must(w.mark('2025-Y'));
  const rows = w.rows().length;
  assert.deepEqual([w.mark('2025-Y', { idempotencyKey: 'said' }), w.mark('2025-Y', { paid: false, idempotencyKey: 'back' })], [first, back]);
  assert.equal(w.mark('2025-Y', { paid: false, idempotencyKey: made }).error, 'idempotency_key_conflict');
  assert.equal(w.rows().length, rows);
});

test('random books: every day and every start the question offers is taken, counts from that day, and «war falsch» is closed exactly where the last month filed is named', () => {
  const seen = { days: 0, starts: 0, filed: 0 };
  for (let seed = 1; seed <= 40; seed += 1) {
    const r = random(seed * 7919);
    const first = ['effektiv', 'saldo'][r(2)];
    const w = last(first, { timing: r(4) === 0 ? 'ist' : 'soll', at: ['2026-06-11T09:00:00.000Z', '2026-12-23T09:00:00.000Z', '2027-01-02T09:00:00.000Z'][r(3)] });
    w.sale('2025-03-10', 500000);
    if (r(2)) w.sale('2026-02-10', 1000000);
    if (r(2)) w.call('vat_mark_filed', { period: first === 'saldo' ? '2025-H1' : ['2025-Q1', '2026-Q1'][r(2)], idempotencyKey: key() });
    const filed = w.store.db.prepare("SELECT MAX(period) AS p FROM period_lock WHERE workspace_id = ? AND reason = 'vat_filed'").get(w.workspaceId).p;
    for (let step = 0; step < 5; step += 1) {
      const to = { ...[SALDO, EFF, { method: 'none', timing: 'soll', registered: false }][r(3)] };
      if (to.method !== 'none' && r(4) === 0) to.timing = 'ist';
      const asked = configure(w, to);
      if (asked.ok) continue;
      const at = `seed ${seed} step ${step}`;
      assert.ok(['vat_method_change_needs_day', 'vat_method_change_undated'].includes(asked.error), `${at}: ${asked.error}`);
      assert.equal(asked.correctionStarts.length === 0, asked.error === 'vat_method_change_undated', at);
      if (asked.correctionStarts.length === 0) {
        assert.equal(asked.filedMonths.at(-1), filed, at);
        seen.filed += 1;
      }
      assert.ok(asked.changeStarts.some((d) => d > w.now.slice(0, 10)), at);
      const answers = [...asked.changeStarts.map((validFrom) => ({ methodChange: { validFrom } })), ...asked.correctionStarts.map((validFrom) => ({ methodCorrection: { reason: 'Falsch erfasst', validFrom } }))];
      for (const answer of answers) {
        w.store.db.exec('SAVEPOINT answer');
        const { config } = must(configure(w, { ...to, ...answer }), `${at} ${JSON.stringify(answer)}`);
        assert.deepEqual([config.method, config.timing], [to.method, to.timing], at);
        if (answer.methodChange) assert.equal(config.methodValidFrom, answer.methodChange.validFrom, at);
        seen[answer.methodChange ? 'days' : 'starts'] += 1;
        w.store.db.exec('ROLLBACK TO answer; RELEASE answer');
      }
      must(configure(w, { ...to, ...answers[r(answers.length)] }), at);
    }
  }
  assert.ok(seen.days > 80 && seen.starts > 30 && seen.filed > 10, JSON.stringify(seen));
});
