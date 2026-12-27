/**
 * «Als bezahlt markiert» where the filing periods are months or a year (US-A07.18), and with a figure entered in the return
 * (US-A07.17): the word, the tile and the older periods take every period a book files. Synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { must, world } from './paid-world.mjs';

const months = ['2026-M07', '2026-M08', '2026-M09', '2026-M10', '2026-M11'];

test('months: the tile names the oldest one, a word stands on a month, and older quarters are said with it', () => {
  const w = world();
  must(w.call('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-07-01', idempotencyKey: 'rhythm' }));
  w.sale('2026-07-10', 500000);
  assert.deepEqual(w.waiting(), ['2026-Q1', '2026-Q2', ...months]);
  assert.equal(w.mark('2026-M12').error, 'period_not_ended');
  assert.equal(w.mark('2026-Q3').error, 'not_a_filing_period');
  const r = must(w.mark('2026-M07', { older: ['2026-Q1', '2026-Q2'] }));
  assert.deepEqual([r.older, w.of('2026-M07').statement.netMinor], [['2026-Q1', '2026-Q2'], 40500]);
  assert.deepEqual([w.waiting(), w.face()[0], w.tile().drill.studioParams], [months.slice(1), '2026-M08', { period: '2026-M08' }]);
  must(w.mark('2026-M07', { takeBack: r.statementId }));
  assert.deepEqual(w.waiting(), ['2026-Q1', '2026-Q2', ...months]);
});

test('a year: it waits once it has ended, and one word ends it', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  must(w.call('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2025-01-01', idempotencyKey: 'rhythm' }));
  w.sale('2025-07-10', 500000);
  assert.deepEqual([w.waiting(), w.face()], [['2025-Y'], ['2025-Y', 40500, 0]]);
  must(w.mark('2025-Y'));
  assert.deepEqual(w.marked('2025-Y'), ['2025-Y']);
});

test('the sum beside the word is the return\'s, entered figures included', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  must(w.call('settings_set', { key: 'vat.entered_boxes', value: true, idempotencyKey: 'boxes' }));
  must(w.call('vat_box_add', { period: '2026-Q1', code: '415', amountMinor: 1000, note: 'Beispiel', idempotencyKey: 'box' }));
  assert.equal(w.returned('2026-01-01', '2026-03-31'), 41500);
  assert.equal(must(w.mark('2026-Q1')).payment.statement.netMinor, 41500);
});

// --- a mark speaks for its months, whatever the book files afterwards (24.12.2026) ---

const rhythm = (w, to, validFrom = '2026-01-01') => must(w.call('vat_filing_rhythm_set', { rhythm: to, validFrom, idempotencyKey: `r-${w.rows().length}-${to}-${w.now}` }));
const M = (n) => `2026-M${String(n).padStart(2, '0')}`;

test('a quarter marked as paid, then months: none of its months is asked for, and the mark is seen with its day', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  w.sale('2026-05-10', 300000);
  must(w.mark('2026-Q1'));
  const said = w.of('2026-Q1').statement;
  rhythm(w, 'monthly');
  assert.deepEqual(w.waiting(), [4, 5, 6, 7, 8, 9, 10, 11].map(M));
  for (const label of [1, 2, 3].map(M)) {
    const p = w.of(label);
    assert.deepEqual([p.marked, p.asks, p.statement, p.saidFor, p.restMinor], [true, false, null, [{ period: '2026-Q1', ...said }], undefined]);
    const again = w.mark(label);
    assert.deepEqual([again.error, again.saidFor], ['already_marked', ['2026-Q1']]);
  }
  assert.equal(said.netMinor, 40500);
  // «older» leaves what is spoken for alone.
  assert.deepEqual(must(w.mark('2026-M04', { older: ['2026-M02'] })).older, []);
  // Back to quarters: the word is the quarter's own again, and April alone does not fill the second one.
  rhythm(w, 'statutory');
  assert.deepEqual([w.of('2026-Q1').statement, w.waiting()], [said, ['2026-Q2', '2026-Q3']]);
});

test('months marked as paid, then a quarter: filled it is paid, else only the rest is asked for', () => {
  const w = world();
  rhythm(w, 'monthly');
  w.sale('2026-01-10', 100000);
  w.sale('2026-02-10', 200000);
  w.sale('2026-05-10', 300000);
  w.sale('2026-06-10', 400000);
  for (const n of [1, 2, 3, 5]) must(w.mark(M(n)));
  rhythm(w, 'statutory');
  const q1 = w.of('2026-Q1');
  assert.deepEqual([q1.marked, q1.saidFor.map((s) => [s.period, s.netMinor]), q1.restMinor], [true, [['2026-M01', 8100], ['2026-M02', 16200], ['2026-M03', 0]], undefined]);
  const q2 = w.of('2026-Q2');
  assert.deepEqual([q2.marked, q2.saidFor.map((s) => s.period), q2.restMinor], [false, ['2026-M05'], 32400]);
  // The tile leads with it and asks for the rest: 567.00 of the return less 243.00.
  const tile = w.tile();
  assert.deepEqual([tile.detail.period, tile.valueRappen, tile.detail.paidMinor, tile.detail.paidParts.map((p) => p.period)], ['2026-Q2', 32400, 24300, ['2026-M05']]);
  assert.equal(w.returned('2026-04-01', '2026-06-30'), 56700);
  // The whole of it can be marked now; taken back, the part stands as before; taken back once more, nothing does.
  must(w.mark('2026-Q2'));
  assert.deepEqual([w.of('2026-Q2').marked, w.waiting()], [true, ['2026-Q3']]);
  must(w.mark('2026-Q2', { paid: false }));
  assert.equal(w.of('2026-Q2').restMinor, 32400);
  assert.deepEqual(must(w.mark('2026-Q2', { paid: false })).older, ['2026-M05']);
  assert.deepEqual([w.of('2026-Q2').saidFor, w.face()], [undefined, ['2026-Q2', 56700, 0]]);
  assert.equal(w.mark('2026-Q2', { paid: false }).error, 'not_marked');
});

test('taking back a month takes back the quarter that speaks for it, and the answer names it', () => {
  const w = world();
  must(w.mark('2026-Q1'));
  rhythm(w, 'monthly');
  const back = must(w.mark('2026-M02', { paid: false }));
  assert.deepEqual([back.older, back.payment.marked], [['2026-Q1'], false]);
  assert.deepEqual(w.waiting().slice(0, 3), [1, 2, 3].map(M));
  assert.deepEqual(w.rows().map((r) => [r.period_label, r.action]), [['2026-Q1', 'paid'], ['2026-Q1', 'withdrawn']]);
});

test('a change of the method keeps it too: a quarter paid, then halves', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  w.sale('2026-05-10', 500000);
  must(w.mark('2026-Q1'));
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodCorrection: { reason: 'War Saldo ab Beginn' }, idempotencyKey: 'saldo' }));
  const half = w.returned('2026-01-01', '2026-06-30');
  assert.equal(half, 67022);
  assert.deepEqual([w.of('2026-H1').marked, w.of('2026-H1').restMinor, w.face()[1]], [false, half - 40500, half - 40500]);
  must(w.mark('2026-H1'));
  assert.deepEqual(w.waiting(), []);
});

test('a booking the mark names is reversed: the months are asked for again', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  const entryId = w.pay('2026-05-20', 40500);
  must(w.mark('2026-Q1', { entryId }));
  rhythm(w, 'monthly');
  assert.equal(w.waiting()[0], '2026-M04');
  w.storno(entryId, '2026-06-01');
  assert.deepEqual(w.waiting().slice(0, 3), [1, 2, 3].map(M));
});

test('random marks and rhythms: a period is asked for exactly when one of its months nobody spoke for, and never the paid sum', () => {
  let changes = 0;
  let partly = 0;
  for (let seed = 1; seed <= 12; seed += 1) {
    let s = seed * 7919;
    const r = (n) => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const w = world();
    rhythm(w, 'monthly');
    const other = world({ store: w.store, ids: w.ids, name: 'Zweites Beispiel GmbH' });
    const net = Array.from({ length: 12 }, (_, i) => (i === 11 ? 0 : 10000 * (1 + r(9))));
    net.forEach((minor, i) => minor > 0 && w.sale(`2026-${String(i + 1).padStart(2, '0')}-10`, minor));
    const tax = net.map((minor) => Math.round(minor * 0.081));
    const span = (label) => (label[5] === 'M' ? [Number(label.slice(6)) - 1] : [0, 1, 2].map((i) => (Number(label[6]) - 1) * 3 + i));
    const words = new Map();
    for (let step = 0; step < 14; step += 1) {
      const labels = must(w.call('vat_periods', { year: '2026' })).periods.filter((p) => p.periodEnd < '2026-12-23').map((p) => p.label);
      const spoken = new Set([...words.keys()].flatMap(span));
      const label = labels[r(r(2) ? 3 : labels.length)];
      const full = span(label).every((m) => spoken.has(m));
      const roll = r(4);
      if (roll === 0) {
        rhythm(w, ['monthly', 'statutory'][r(2)], ['2026-01-01', '2026-04-01', '2026-07-01'][r(3)]);
        changes += 1;
      } else if (roll === 1) {
        const around = [...words.keys()].filter((l) => span(label).every((m) => span(l).includes(m)));
        const gone = around.length > 0 ? around : [...words.keys()].filter((l) => span(l).every((m) => span(label).includes(m)));
        assert.equal(w.mark(label, { paid: false }).ok, gone.length > 0);
        gone.forEach((l) => words.delete(l));
      } else {
        assert.equal(w.mark(label).ok, !full);
        if (!full) words.set(label, true);
      }
      const now = new Set([...words.keys()].flatMap(span));
      const list = must(w.call('vat_periods', { year: '2026' })).periods.filter((p) => p.periodEnd < '2026-12-23').map((p) => p.label);
      const open = list.filter((l) => span(l).some((m) => !now.has(m)));
      assert.deepEqual(w.waiting(), open, `seed ${seed} step ${step}`);
      if (open.length === 0) continue;
      const rest = span(open[0]).filter((m) => !now.has(m)).reduce((sum, m) => sum + tax[m], 0);
      if (rest !== span(open[0]).reduce((sum, m) => sum + tax[m], 0)) partly += 1;
      assert.equal(w.face()[1], rest, `seed ${seed} step ${step}: ${open[0]}`);
    }
    assert.equal(other.rows().length, 0);
    assert.equal(other.waiting()[0], '2026-Q1');
  }
  assert.ok(changes > 20 && partly > 5, `${changes} changes, ${partly} partly paid`);
});
