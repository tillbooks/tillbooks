/**
 * F00 `mwst_due` (owner, 23.12.2026): the tile leads with the oldest ended MWST period nobody marked as paid, filed or not, with
 * the return's own sum and, beside it, what bookings without a tax code added to the MWST accounts. The critics' books of all rounds
 * are here. Synthetic by construction: invented company, invented amounts, in-memory books.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { must, world } from '../vat/paid-world.mjs';

const july = (more = {}) => world({ created: '2026-07-01T08:00:00.000Z', ...more });

test('the oldest ended quarter leads, filed or not, with the return\'s sum and its date; a word moves the tile on', () => {
  const w = world();
  w.sale('2026-05-10', 1000000);
  w.sale('2026-08-10', 500000);
  w.sale('2026-11-10', 200000);
  assert.deepEqual(w.waiting(), ['2026-Q1', '2026-Q2', '2026-Q3']);
  must(w.mark('2026-Q1'));
  const t = w.tile();
  assert.deepEqual([t.detail.period, t.valueRappen, t.detail.dueDate, t.detail.filed, t.asOf], ['2026-Q2', 81000, '2026-08-29', false, '2026-06-30']);
  assert.equal(w.returned('2026-04-01', '2026-06-30'), 81000);
  assert.deepEqual([t.drill.studioParams, t.drill.params.periodStart], [{ period: '2026-Q2' }, '2026-04-01']);
  w.file('2026-Q2');
  assert.deepEqual([w.tile().detail.period, w.tile().detail.filed], ['2026-Q2', true]);
  must(w.mark('2026-Q2'));
  assert.deepEqual(w.face(), ['2026-Q3', 40500, 0]);
  must(w.mark('2026-Q3'));
  assert.deepEqual([w.face(), w.waiting()], [['2026-Q4', 16200, 0], []], 'none left: the running one');
});

test('the tile says nothing it cannot know: no word for paid, overdue, asked or nothing booked in its answer', () => {
  const w = july();
  w.sale('2026-08-10', 500000);
  const keys = Object.keys(w.tile().detail).sort();
  assert.deepEqual(keys, ['creditMinor', 'dueDate', 'figure', 'filed', 'period', 'periodEnd', 'periodStart', 'refusal', 'unmarked', 'withoutTaxCodeMinor']);
});

test('a credit is the figure below zero, a zero is a zero, and each waits for its one click', () => {
  const w = world({ created: '2026-04-01T08:00:00.000Z' });
  w.buy('2026-05-05', 100000);
  assert.deepEqual([w.face(), w.tile().detail.creditMinor], [['2026-Q2', -8100, 0], 8100]);
  w.file('2026-Q2');
  assert.equal(w.tile().detail.period, '2026-Q2');
  must(w.mark('2026-Q2'));
  assert.deepEqual(w.face(), ['2026-Q3', 0, 0]);
});

test('a return A07 refuses: no sum, the reason, and one click marks it', () => {
  const w = july({ timing: 'ist' });
  w.sale('2026-08-10', 500000);
  const t = w.tile();
  assert.deepEqual([t.ok, t.detail.period, t.valueRappen, t.detail.creditMinor, typeof t.detail.refusal], [true, '2026-Q3', null, null, 'string']);
  assert.equal(t.detail.refusal, w.call('vat_return', { periodStart: '2026-07-01', periodEnd: '2026-09-30' }).error);
  const area = must(w.call('area_figures', { area: 'accounting' })).figures.find((f) => f.navId === 'mwst');
  assert.deepEqual([area.value, area.sub], [{ kind: 'period', period: '2026-Q3' }, { code: 'unfiled', tone: 'warn' }]);
  must(w.mark('2026-Q3'));
  assert.equal(w.tile().detail.period, '2026-Q4');
});

test('MWST without a tax code stands beside the return\'s sum, in whatever shape it was booked', () => {
  const shapes = {
    'a sale in one booking': [[['1020', 1081000], ['3200', -1000000], ['2200', -81000]], 81000],
    'its tax alone, against income': [[['3200', 81000], ['2200', -81000]], 81000],
    'its tax alone, against the customer': [[['1100', 81000], ['2200', -81000]], 81000],
    'its tax alone, from the bank': [[['1020', 81000], ['2200', -81000]], 81000],
    'a purchase': [[['6500', 100000], ['1171', 8100], ['1020', -108100]], 8100],
    'reverse charge, both sides': [[['1171', 8100], ['2200', -8100]], 16200],
    'interest of the ESTV': [[['6900', 500], ['2201', -500]], 500],
    'a payment': [[['2200', 40500], ['1020', -40500]], 0],
    'a payment with interest, via Kreditoren': [[['2201', 40500], ['6900', 500], ['2000', -41000]], 0],
    'a refund of Vorsteuer': [[['1020', 8100], ['1171', -8100]], 0],
    'a refund less a fee': [[['1020', 7600], ['6900', 500], ['1170', -8100]], 0],
    'a transfer to 2201 at the end of the quarter': [[['2200', 231000], ['1170', -30000], ['2201', -201000]], 0],
    'one payment to the ESTV and for a purchase': [[['2200', 40500], ['1171', 8100], ['1020', -48600]], 8100],
    'a transfer with a credit left': [[['2200', 20000], ['1170', -30000], ['1300', 10000]], 0],
    'no MWST at all': [[['6500', 5000], ['1020', -5000]], 0],
  };
  for (const [label, [lines, minor]] of Object.entries(shapes)) {
    const w = july();
    w.book('2026-08-10', lines);
    assert.deepEqual(w.face(), ['2026-Q3', 0, minor], label);
    assert.equal(w.returned('2026-07-01', '2026-09-30'), 0, `${label}: the return leaves it out`);
  }
});

test('a payment never hides a sale of the same sum; a Storno removes its booking, a Storno of the Storno brings it back', () => {
  const w = july();
  w.pay('2026-08-20', 40500);
  const sale = w.book('2026-09-20', [['1100', 40500], ['2200', -40500]]);
  assert.deepEqual(w.face(), ['2026-Q3', 0, 40500]);
  const back = w.storno(sale, '2026-10-05');
  assert.deepEqual(w.face(), ['2026-Q3', 0, 0], 'reversed in the next quarter: it no longer stands');
  must(w.mark('2026-Q3'));
  assert.deepEqual(w.face(), ['2026-Q4', 0, 0], 'and the Storno itself is no booking of the next one');
  w.storno(back, '2026-10-06');
  assert.deepEqual(w.face(), ['2026-Q4', 0, 0]);
  w.storno(w.pay('2026-11-01', 40500), '2026-11-02');
  assert.deepEqual(w.face(), ['2026-Q4', 0, 0], 'the Storno of a payment adds nothing');
});

test('a booking with a tax code, the settlement and the opening entry are not «without a tax code»', () => {
  const w = world({ created: '2026-07-10T08:00:00.000Z' });
  w.open('2026-07-01', [['1020', 500000], ['2201', -231000], ['2800', -269000]]);
  w.sale('2026-08-10', 500000);
  w.buy('2026-08-12', 100000);
  assert.deepEqual(w.face(), ['2026-Q3', 32400, 0]);
  w.file('2026-Q3');
  must(w.call('vat_settlement_post', { period: '2026-Q3', idempotencyKey: 's' }));
  assert.deepEqual(w.face(), ['2026-Q3', 32400, 0]);
  // A quarter of refunded purchases: here the settlement itself raises 1170, and it is still no booking without a tax code.
  const r = july();
  r.sale('2026-08-10', 500000);
  r.book('2026-08-12', [['1500', -100000, 'VST-M'], ['1170', -8100], ['1020', 108100]]);
  r.file('2026-Q3');
  must(r.call('vat_settlement_post', { period: '2026-Q3', idempotencyKey: 's' }));
  assert.deepEqual(r.face(), ['2026-Q3', 48600, 0]);
  const s = world({ method: 'saldo', created: '2026-01-05T08:00:00.000Z' });
  s.sale('2026-03-10', 100000);
  s.file('2026-H1');
  must(s.call('vat_settlement_post', { period: '2026-H1', idempotencyKey: 's' }));
  assert.deepEqual(s.face(), ['2026-H1', s.returned('2026-01-01', '2026-06-30'), 0]);
});

test('one credit explains nothing any more: the second booking of its sum shows (critic of 24.12., block 1)', () => {
  const w = world();
  w.book('2026-02-10', [['6500', 100000, 'VST-I'], ['1171', 8100], ['1020', -108100]]);
  w.file('2026-Q1');
  const refund = w.book('2026-05-05', [['1020', 8100], ['2201', -8100]]);
  must(w.mark('2026-Q1', { entryId: refund }));
  w.book('2026-05-20', [['1100', 100000], ['3200', -100000]]);
  w.book('2026-05-20', [['1100', 8100], ['2200', -8100]]);
  w.file('2026-Q2');
  assert.deepEqual(w.face(), ['2026-Q2', 0, 16200]);
});

test('the old system\'s quarter: led with only when these books or vat.due_from reach it, and a word on it holds (block 2)', () => {
  const w = world();
  w.open('2026-01-01', [['1020', 500000], ['2201', -231000], ['2800', -269000]]);
  assert.equal(w.waiting()[0], '2026-Q1');
  must(w.call('settings_set', { key: 'vat.due_from', value: '2025-10-01', idempotencyKey: 'from' }));
  assert.deepEqual(w.face(), ['2025-Q4', 0, 0]);
  must(w.mark('2025-Q4'));
  must(w.call('settings_reset', { key: 'vat.due_from', idempotencyKey: 'none' }));
  w.book('2025-12-31', [['6900', 500], ['2201', -500]]);
  assert.deepEqual([w.marked('2025-Q4'), w.waiting()[0]], [['2025-Q4'], '2026-Q1']);
  must(w.mark('2025-Q4', { paid: false }));
  assert.deepEqual(w.face(), ['2025-Q4', 0, 500]);
});

test('from where: the books\' first quarter, an earlier booking that stands, the Stichtag, or vat.due_from', () => {
  assert.deepEqual(world({ created: '2026-10-05T08:00:00.000Z' }).waiting(), []);
  assert.deepEqual(world({ created: '2025-10-01T08:00:00.000Z' }).waiting(), ['2025-Q4', '2026-Q1', '2026-Q2', '2026-Q3']);
  // A company that starts in July and books the first half afterwards.
  const back = july();
  back.sale('2026-02-10', 100000);
  assert.deepEqual(back.waiting(), ['2026-Q1', '2026-Q2', '2026-Q3']);
  // A mistyped year stands until its Storno.
  const typo = july();
  const wrong = typo.book('2016-08-10', [['6500', 5000], ['1020', -5000]]);
  assert.equal(typo.tile().detail.period, '2016-Q3');
  typo.storno(wrong, '2016-08-10');
  assert.deepEqual(typo.waiting(), ['2026-Q3']);
  const opened = (asOf) => {
    const w = world({ created: '2026-12-01T08:00:00.000Z' });
    w.open(asOf, [['1000', 100000], ['2800', -100000]]);
    return w.waiting();
  };
  assert.deepEqual([opened('2026-06-30'), opened('2026-07-01'), opened('2026-08-31')], [['2026-Q3'], ['2026-Q3'], ['2026-Q3']]);
  const w = world();
  must(w.call('settings_set', { key: 'vat.due_from', value: '2026-08-15', idempotencyKey: 'a' }));
  assert.deepEqual(w.waiting(), ['2026-Q3']);
  must(w.call('settings_set', { key: 'vat.due_from', value: '2026-06-30', idempotencyKey: 'last-day' }));
  assert.deepEqual(w.waiting(), ['2026-Q2', '2026-Q3'], 'a period that ends on that day is in');
  assert.equal(w.call('settings_set', { key: 'vat.due_from', value: '2026-02-30', idempotencyKey: 'b' }).error, 'invalid_setting_value');
});

test('a quarter waits, and can be marked, from the day after its end', () => {
  const last = july({ at: '2026-09-30T09:00:00.000Z' });
  assert.deepEqual([last.waiting(), last.tile().detail.period], [[], '2026-Q3']);
  assert.equal(last.mark('2026-Q3').error, 'period_not_ended');
  const next = july({ at: '2026-10-01T09:00:00.000Z' });
  assert.deepEqual(next.waiting(), ['2026-Q3']);
  must(next.mark('2026-Q3'));
});

test('Saldo leads with half-years; a book without a MWST method has no figure', () => {
  const s = world({ method: 'saldo' });
  assert.deepEqual([s.waiting(), s.tile().detail.dueDate], [['2026-H1'], '2026-08-29']);
  const none = world({ method: 'none' }).tile();
  assert.deepEqual([none.ok, none.error], [false, 'needs_vat_config']);
});

test('the page range does not move it; vatFigure running names the period of the range end, as before', () => {
  const w = july();
  w.sale('2026-08-10', 500000);
  w.sale('2026-11-10', 200000);
  assert.deepEqual(w.tile({ from: '2026-01-01', to: '2026-03-31' }), w.tile());
  assert.deepEqual(w.face({ vatFigure: 'running' }), ['2026-Q4', 16200, 0]);
  assert.deepEqual([w.face({ vatFigure: 'running', from: '2026-08-01', to: '2026-08-31' }), w.tile({ vatFigure: 'running' }).detail.unmarked], [['2026-Q3', 40500, 0], []]);
  const bad = w.call('dashboard_tile', { tile: 'mwst_due', from: '2026-12-01', to: '2026-12-31', vatFigure: 'oldest' });
  assert.deepEqual([bad.error, bad.field], ['invalid_input', 'vatFigure']);
  const wall = must(w.call('dashboard_overview', { from: '2026-12-01', to: '2026-12-31' })).tiles.find((t) => t.tile === 'mwst_due');
  assert.deepEqual([wall.detail.period, wall.valueRappen], ['2026-Q3', 40500]);
});

test('§H-TENANT: another book in the same store changes neither the period nor a figure', () => {
  const a = july();
  a.sale('2026-08-10', 500000);
  const before = a.tile();
  const b = world({ store: a.store, ids: a.ids, name: 'Zweite Muster AG', created: '2020-01-05T08:00:00.000Z' });
  b.book('2026-08-10', [['1100', 8100], ['2200', -8100]]);
  must(b.mark('2026-Q3'));
  assert.deepEqual(a.tile(), before);
});

test('a draft adds nothing beside the sum and does not move the start', () => {
  const w = july();
  const draft = (date) => must(w.call('save_draft', { date, description: 'Entwurf', lines: [{ account: w.acc('1100'), debit: 8100 }, { account: w.acc('2200'), credit: 8100 }], idempotencyKey: date }));
  draft('2026-08-10');
  draft('2026-02-10');
  assert.deepEqual([w.waiting(), w.face()], [['2026-Q3'], ['2026-Q3', 0, 0]]);
});
