// A42 section 18, «gilt ab»: which clearing account a source books on, day by day. The numbers are those of the paper
// check (docs/planning/lane-rulings/ui87-books-turnover-clearing-cases.md), its figures the expected ones. SYNTHETIC.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { settlementReview, setSettlementTemplate, getSettlementTemplate } from '../../dist/core/settlement/index.js';
import { setBankStandard } from '../../dist/core/banking/index.js';
import { archiveAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { lockPeriod } from '../../dist/core/ledger/periods.js';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { refused, templateKinds } from './support.mjs';
import { BD, MC, TO, MODES, ONE, TWO, F, G, H, ev, world, list, change, template, question, feed, bankLine, proposal, bookLine, pay, reopen, bookOpen, post, undo, entries, lines, balances, payouts, mark, call, key, must } from './clearing-days-support.mjs';

afterEach(assertClaimInvariantHolds);

const S = (a) => `${a}+108.10 2200-8.10 3400-100.00`;
const f1 = (a) => `${a}-3.24 1170+0.24 6940+3.00`;
const f2 = (a) => `${a}-1.08 1170+0.08 6940+1.00`;
const G_BD = '2026-11-03 Bk+103.78 1170+0.24 1170+0.08 2200-8.10 3400-100.00 6940+3.00 6940+1.00';
const H_BD = '2026-12-12 Bk+104.86 1170+0.24 2200-8.10 3400-100.00 6940+3.00';
const single = (a, b, c) => [`2026-10-28 ${S(a)}`, `2026-10-28 ${f1(a)}`, `2026-11-01 ${f2(b)}`, `2026-11-03 Bk+103.78 ${c}-103.78`];
const onH = (a) => [`2026-12-10 ${S(a)}`, `2026-12-10 ${f1(a)}`, `2026-12-12 Bk+104.86 ${a}-104.86`];

/** What a book shows at the end: its entries, what stands on A and B, the payouts by month, the mark. */
function shows(t, { booked, a = 0, b = 0, paid = {}, marked = {} }, what = '') {
  if (booked !== undefined) assert.deepEqual(entries(t), lines(...booked), `${what} entries`);
  if (a !== null) assert.deepEqual(balances(t), [Math.round(a * 100), Math.round(b * 100)], `${what} balances of A and B`);
  const minor = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 100)]));
  assert.deepEqual(payouts(t), minor(paid), `${what} payouts`);
  assert.deepEqual(mark(t), minor(marked), `${what} mark`);
}
const each = (name, expect, run) => {
  for (const [mode, want] of Object.entries(expect)) test(`${name} (${mode})`, () => { const t = world(mode); shows(t, { ...want, ...run(t) }, mode); });
};

// --- one payout, one account ----------------------------------------------------------------------------------------

const ONE_F = {
  [BD]: { booked: ['2026-09-29 B+104.86 1170+0.24 2200-8.10 3400-100.00 6940+3.00', '2026-10-03 Bk+103.78 B-104.86 1170+0.08 6940+1.00'], paid: { '2026-10': 103.78 } },
  [MC]: { booked: [`2026-09-29 ${S('B')}`, `2026-09-29 ${f1('B')}`, `2026-10-01 ${f2('B')}`, '2026-10-03 Bk+103.78 B-103.78'], paid: { '2026-10': 103.78 } },
};
const TWO_G = {
  [BD]: { booked: [G_BD], paid: { '2026-11': 103.78 } },
  [MC]: { booked: single('B', 'B', 'B'), paid: { '2026-11': 103.78 } },
};
each('1: a payout across the quarter books on the account of its bank line', {
  ...ONE_F,
  [TO]: { booked: [`2026-09-29 ${S('A')}`, `2026-09-29 ${f1('A')}`, `2026-10-01 ${f2('B')}`, '2026-10-03 Bk+103.78 B-103.78'], a: 104.86, b: -104.86, paid: { '2026-10': 103.78 } },
}, (t) => { list(t, 'A B:2026-10-01'); must(feed(t, F)); pay(t, '2026-10-03', 103.78, 'fp'); });

each('2: the same within one quarter', { ...TWO_G, [TO]: { booked: single('A', 'B', 'B'), a: 104.86, b: -104.86, paid: { '2026-11': 103.78 } } }, (t) => {
  list(t, 'A B:2026-11-01'); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp');
});
test('3: the transfer the question shows is posted as it stands, and both accounts are even', () => {
  const t = world(TO);
  list(t, 'A B:2026-11-01'); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp');
  const [left] = question(t).left;
  assert.deepEqual([left.accountNumber, left.balanceMinor, left.why, left.transfer.date], ['1095', 10486, null, '2026-11-01']);
  must(call(t, 'post_entry', { date: left.transfer.date, lines: left.transfer.lines, source: 'manual', description: 'Umbuchung', idempotencyKey: key() }));
  shows(t, { booked: [...single('A', 'B', 'B'), '2026-11-01 B+104.86 A-104.86'], paid: { '2026-11': 103.78 } });
  assert.deepEqual(question(t).left, []);
});
const FOUR = { paid: { '2026-11': 103.78, '2026-12': 104.86 } };
each('4: the change after the last booking', { [BD]: { booked: [G_BD, H_BD], ...FOUR }, [MC]: { booked: [...single('A', 'A', 'A'), ...onH('B')], ...FOUR }, [TO]: { booked: [...single('A', 'A', 'A'), ...onH('B')], ...FOUR } }, (t) => {
  must(template(t, 'A')); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp');
  const q = question(t, 'B');
  assert.deepEqual([q.asks, q.lastDay, q.from, q.left], [true, '2026-11-03', '2026-11-04', []]);
  change(t, 'B', q.from); must(feed(t, H)); pay(t, '2026-12-12', 104.86, 'hp');
});
each('5: earlier days entered after the change stay on their account', { [BD]: TWO_G[BD], [MC]: { booked: single('A', 'A', 'A'), paid: { '2026-11': 103.78 } }, [TO]: { booked: single('A', 'A', 'A'), paid: { '2026-11': 103.78 } } }, (t) => {
  list(t, 'A B:2026-11-10'); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp');
});

// --- what counts as a payout, by hand (transfer_only) ---------------------------------------------------------------

const byHand = (name, days, posts, want) => test(name, () => { const t = world(TO); list(t, days); for (const [day, legs] of posts) post(t, day, legs); shows(t, { a: null, ...want }); });
byHand('6: into an account that has ended is a payout', 'K A:2026-04-01', [['2026-05-05', 'K+52.22 A-52.22']], { paid: { '2026-05': 52.22 } });
byHand('7: into the account of the day is the balance moving', 'K A:2026-04-01 K:2026-07-01', [['2026-05-05', 'K+52.22 A-52.22'], ['2026-07-03', 'K+7.00 A-7.00']], { paid: { '2026-05': 52.22 } });
byHand('8: the balance moved on the first day of the new account', 'A B:2026-11-01', [['2026-11-01', 'B+58.10 A-58.10']], {});
test('9: the same taken back in another month', () => {
  const t = world(TO); list(t, 'A B:2026-11-01');
  undo(t, post(t, '2026-11-01', 'B+58.10 A-58.10').entryId, '2026-12-01');
  shows(t, { booked: ['2026-11-01 B+58.10 A-58.10', '2026-12-01 A+58.10 B-58.10'] });
});
byHand('10: the day before, the book cannot tell it from a payout: named', 'A B:2026-11-01', [['2026-10-31', 'B+58.10 A-58.10']], { marked: { B: 58.1 } });
const KASSE = [['2026-09-05', '6500+900.00 K-900.00'], ['2026-09-06', 'Bk+400.00 K-400.00']];
byHand('11: a Kasse named by mistake, until a day', 'K A:2026-09-30', KASSE, { paid: { '2026-09': 400 } });
test('12: the same from the beginning', () => {
  const t = world(TO); must(template(t, 'K')); for (const [d, l] of KASSE) post(t, d, l);
  change(t, 'A', 'beginning');
  shows(t, { a: null });
  assert.deepEqual(must(getSettlementTemplate(t.ctx, ONE)).templates[0].clearingDays.map((r) => [r.accountNumber, r.from]), [['1095', null]]);
});
const FEE = [['2026-10-14', 'Bk+97.00 6940+3.00 A-100.00']];
byHand('13: a payout off the account that ended is named, a bill paid from it is not', 'A B:2026-10-10', [...FEE, ['2026-10-15', '6500+9.00 1170+0.73 A-9.73']], { marked: { A: 100 } });
byHand('14: a payout with its fee counts whole', 'A', FEE, { paid: { '2026-10': 100 } });
byHand('15: an expense from the former Kasse is nothing', 'K A:2026-10-01', [['2026-10-12', '6500+9.00 K-9.00']], {});
byHand('16: a deposit from the former Kasse is named (known noise)', 'K A:2026-10-01', [['2026-10-12', '6500+9.00 K-9.00'], ['2026-10-13', 'Bk+3.00 K-3.00']], { marked: { K: 3 } });
byHand('17: the day after the last payout', 'A B:2026-11-13', [['2026-11-12', 'Bk+50.00 A-50.00']], { paid: { '2026-11': 50 } });
byHand('18: the same day would lose it, so it is named', 'A B:2026-11-12', [['2026-11-12', 'Bk+50.00 A-50.00']], { marked: { A: 50 } });
for (const mode of MODES) {
  test(`19: a payout by hand is a use of the account, with no event booked (${mode})`, () => {
    const t = world(mode); must(template(t, 'A')); post(t, '2026-06-12', 'Bk+50.00 A-50.00');
    const q = question(t, 'B');
    assert.deepEqual([q.asks, q.lastDay, q.from], [true, '2026-06-12', '2026-06-13']);
    const r = refused(template(t, 'B'), 'clearing_from_required');
    assert.deepEqual([r.lastDay, r.from, r.account], ['2026-06-12', '2026-06-13', '1095']);
    change(t, 'B', q.from);
    shows(t, { a: null, paid: { '2026-06': 50 } });
  });
}

// --- the day corrected after the booking -----------------------------------------------------------------------------

const early = (t) => { must(template(t, 'A')); must(feed(t, G)); const p = pay(t, '2026-11-03', 103.78, 'gp'); change(t, 'B', '2026-11-10'); change(t, 'B', '2026-11-01'); return p; };
each('20: the day set before a booked payout', {
  [BD]: { booked: [G_BD], paid: { '2026-11': 103.78 } },
  [MC]: { booked: single('A', 'A', 'A'), marked: { A: 103.78 } },
  [TO]: { booked: single('A', 'A', 'A'), marked: { A: 103.78 } },
}, (t) => { early(t); });
each('21: its line taken back', { [BD]: {}, [MC]: {}, [TO]: { a: 103.78 } }, (t) => { reopen(t, early(t).id); });
each('22: and booked again', { [BD]: { paid: { '2026-11': 103.78 } }, [MC]: { paid: { '2026-11': 103.78 } }, [TO]: { a: 103.78, b: -103.78, paid: { '2026-11': 103.78 } } }, (t) => {
  const { id } = early(t); reopen(t, id);
  must(bookLine(t, id, t.mode === TO ? { kind: 'accounts', legs: [{ accountId: t.acc('1096'), amountMinor: 10378 }] } : proposal(t, id)));
});
for (const [no, events, day, from, ref, want] of [['23', F, '2026-10-03', '2026-10-01', 'fp', ONE_F], ['24', G, '2026-11-03', '2026-11-01', 'gp', TWO_G]]) {
  for (const mode of [BD, MC]) {
    test(`${no}: a proposal seen before the change (${mode})`, () => {
      const t = world(mode); must(template(t, 'A')); must(feed(t, events));
      const id = bankLine(t, day, 10378, ref);
      const old = proposal(t, id);
      change(t, 'B', from);
      const again = bookLine(t, id, old);
      if (no === '24' && mode === BD) must(again); // its lines name no clearing account
      else { assert.equal(again.ok, false, 'the old plan is refused'); must(bookLine(t, id, proposal(t, id))); }
      shows(t, want[mode]);
    });
  }
}
const RESERVE = [ev('r1', 'sale', '2026-10-28', 108.1, 8.1, 'rp1'), ev('r2', 'reserve', '2026-10-28', -5, null, 'rp1'), ev('rp1', 'bank_payout', '2026-11-02', -103.1, null, 'rp1'), ev('r3', 'sale', '2026-12-01', 108.1, 8.1, 'rp2'), ev('r4', 'reserve', '2026-12-01', 5, null, 'rp2'), ev('rp2', 'bank_payout', '2026-12-02', -113.1, null, 'rp2')];
const HELD = { a: 5, b: -5, paid: { '2026-11': 103.1, '2026-12': 113.1 } };
each('25: a reserve held on one account and released on the other', {
  [BD]: { booked: ['2026-11-03 Bk+103.10 A+5.00 2200-8.10 3400-100.00', '2026-12-03 Bk+113.10 B-5.00 2200-8.10 3400-100.00'], ...HELD },
  [MC]: { booked: [`2026-10-28 ${S('A')}`, '2026-11-03 Bk+103.10 A-103.10', `2026-12-01 ${S('B')}`, '2026-12-03 Bk+113.10 B-113.10'], ...HELD },
  [TO]: { booked: [`2026-10-28 ${S('A')}`, '2026-11-03 Bk+103.10 A-103.10', `2026-12-01 ${S('B')}`, '2026-12-03 Bk+113.10 B-113.10'], ...HELD },
}, (t) => { list(t, 'A B:2026-11-04'); must(feed(t, RESERVE)); pay(t, '2026-11-03', 103.1, 'rp1'); pay(t, '2026-12-03', 113.1, 'rp2'); });

// --- two sources -----------------------------------------------------------------------------------------------------

for (const mode of MODES) {
  test(`26: two sources on one account, one leaves it (${mode})`, () => {
    const t = world(mode); list(t, 'A B:2026-11-10'); must(template(t, 'A', {}, TWO));
    must(feed(t, G, TWO)); pay(t, '2026-11-03', 103.78, 'gp', TWO);
    post(t, '2026-11-10', 'B+20.00 A-20.00'); post(t, '2026-11-12', 'Bk+15.00 A-15.00');
    must(feed(t, H)); pay(t, '2026-12-12', 104.86, 'hp');
    shows(t, { a: null, paid: { '2026-11': 118.78, '2026-12': 104.86 } });
    assert.deepEqual(question(t).left.map((l) => [l.accountNumber, l.transfer, l.why]), [['1095', null, 'other_source']], 'money of two sources is offered to nobody');
  });
}
test('27: two sources swap their accounts', () => {
  const t = world(TO); list(t, 'A B:2026-11-01'); list(t, 'B A:2026-11-01', TWO);
  for (const [d, l] of [['2026-11-01', 'B+43.00 A-43.00'], ['2026-11-01', 'A+27.00 B-27.00'], ['2026-11-09', 'Bk+43.00 B-43.00'], ['2026-11-10', 'Bk+27.00 A-27.00']]) post(t, d, l);
  shows(t, { a: null, paid: { '2026-11': 70 } });
});
test('28: an account nobody has for three days', () => {
  const t = world(TO); list(t, 'A B:2026-11-01'); list(t, 'K A:2026-11-05', TWO);
  post(t, '2026-11-03', 'Bk+11.00 A-11.00'); post(t, '2026-11-07', 'Bk+12.00 A-12.00');
  shows(t, { a: null, paid: { '2026-11': 12 }, marked: { A: 11 } });
});

// --- payouts of nothing, open events, the turn of the year -------------------------------------------------------------

const ZERO = [ev('z1', 'sale', '2026-09-29', 108.1, 8.1, 'zp'), ev('z2', 'third_party_payout', '2026-09-29', -108.1, -8.1, 'zp'), ev('zp', 'bank_payout', '2026-10-02', 0, null, 'zp')];
each('29: a payout of 0.00 goes by its own day', {
  [BD]: { booked: ['2026-09-29 1170+8.10 2200-8.10 3400-100.00 4400+100.00'] },
  [MC]: { booked: [`2026-09-29 ${S('B')}`, '2026-09-29 B-108.10 1170+8.10 4400+100.00'] },
}, (t) => { list(t, 'A B:2026-10-01'); must(feed(t, ZERO)); bookOpen(t); });
each('30: events no payout names go by the last of them', {
  [BD]: { booked: ['2026-06-03 B+107.02 1170+0.08 2200-8.10 3400-100.00 6940+1.00'], b: 107.02 },
  [MC]: { booked: [`2026-06-01 ${S('B')}`, `2026-06-03 ${f2('B')}`], b: 107.02 },
}, (t) => { list(t, 'A B:2026-06-02'); must(feed(t, [ev('o1', 'sale', '2026-06-01', 108.1, 8.1), ev('o2', 'processing_fee', '2026-06-03', -1.08, -0.08)])); bookOpen(t, '2026-07-01T09:00:00.000Z'); });
const YEAR = [ev('y1', 'sale', '2026-12-29', 108.1, 8.1, 'yp'), ev('y2', 'processing_fee', '2026-12-29', -3.24, -0.24, 'yp'), ev('yp', 'bank_payout', '2027-01-02', -104.86, null, 'yp')];
each('31: the change at the turn of the year', {
  [BD]: { booked: ['2026-12-29 B+104.86 1170+0.24 2200-8.10 3400-100.00 6940+3.00', '2027-01-03 Bk+104.86 B-104.86'], paid: { '2027-01': 104.86 } },
  [MC]: { booked: [`2026-12-29 ${S('B')}`, `2026-12-29 ${f1('B')}`, '2027-01-03 Bk+104.86 B-104.86'], paid: { '2027-01': 104.86 } },
  [TO]: { booked: [`2026-12-29 ${S('A')}`, `2026-12-29 ${f1('A')}`, '2027-01-03 Bk+104.86 B-104.86'], a: 104.86, b: -104.86, paid: { '2027-01': 104.86 } },
}, (t) => { list(t, 'A B:2027-01-01'); must(feed(t, YEAR)); pay(t, '2027-01-03', 104.86, 'yp'); });
test('32: a late sale after the transfer stands on the old account, and the question goes on naming it', () => {
  const t = world(TO); list(t, 'A B:2026-11-01'); must(feed(t, G)); post(t, '2026-11-01', 'B+104.86 A-104.86');
  must(feed(t, [ev('late', 'sale', '2026-10-30', 54.05, 4.05)]));
  shows(t, { a: 54.05, b: 103.78 });
  assert.deepEqual(question(t).left.map((l) => [l.accountNumber, l.balanceMinor, l.why]), [['1095', 5405, null]]);
});
test('33: a payout taken back counts in its own month, by the account of the day it takes back', () => {
  const t = world(TO); list(t, 'A B:2026-11-10'); undo(t, post(t, '2026-11-05', 'Bk+35.00 A-35.00').entryId, '2026-12-02');
  shows(t, { paid: { '2026-11': 35, '2026-12': -35 } });
});
byHand('34: money that came back, and a fee by hand', 'A', [['2026-10-05', 'A+2.00 Bk-2.00'], ['2026-11-30', '6940+5.00 A-5.00']], { paid: { '2026-10': -2 } });

// --- a list nobody confirmed, and the acts ----------------------------------------------------------------------------

/** The template changed its account before the days were kept: what an older book looks like. */
function unconfirmed(t, account) {
  t.store.db.exec('DROP TRIGGER settlement_clearing_day_no_delete');
  must(template(t, account, { clearingFrom: 'beginning' }));
  t.store.db.prepare('DELETE FROM settlement_clearing_day WHERE workspace_id = ?').run(t.workspaceId);
}
each('35: a change nobody gave a day: the account of today counts, and what left the former one is named', {
  [BD]: FOUR, [MC]: { paid: { '2026-12': 104.86 }, marked: { A: 103.78 } }, [TO]: { paid: { '2026-12': 104.86 }, marked: { A: 103.78 } },
}, (t) => {
  must(template(t, 'A')); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp'); unconfirmed(t, 'B');
  const q = question(t);
  // By `breakdown` the payout left no line on A, so no day has to be said for it.
  const then = t.mode === BD ? [['1096', null]] : [['1095', null], ['1096', '2026-11-04']];
  assert.deepEqual([q.confirmed, q.then.map((r) => [r.accountNumber, r.from])], [false, then]);
  must(feed(t, H)); pay(t, '2026-12-12', 104.86, 'hp');
});
test('36: a bank rule that still names the old account is named by the question', () => {
  const t = world(TO); must(template(t, 'A')); must(feed(t, G));
  must(setBankStandard(t.ctx, { bankTxnId: bankLine(t, '2026-11-03', 10378, 'gp'), accountId: t.acc('1095'), taxCode: null, idempotencyKey: key() }));
  assert.deepEqual(question(t).rules, []);
  assert.deepEqual(question(t, 'B').rules.map((r) => r.accountNumber), ['1095']);
});
test('37: an archived account refuses the events of its own days only', () => {
  const t = world(TO); list(t, 'A B:2026-11-01'); must(archiveAccount(t.ctx, { accountId: t.acc('1095'), idempotencyKey: key() }));
  const done = must(feed(t, G));
  assert.deepEqual(done.events.map((e) => [e.id, e.outcome, e.code]).slice(0, 3), [['gs', 'refused', 'clearing_account_unusable'], ['gf1', 'refused', 'clearing_account_unusable'], ['gf2', 'booked', undefined]]);
  shows(t, { booked: [`2026-11-01 ${f2('B')}`], b: -1.08 });
});
test('38: the account of a bank account is no clearing account, on no day', () => {
  const t = world(TO); must(template(t, 'A'));
  refused(template(t, 'Bk', { clearingFrom: '2026-11-01' }), 'clearing_account_is_bank');
  refused(template(t, 'B', { clearingDays: [{ accountId: t.acc('1020') }, { accountId: t.acc('1096'), from: '2026-11-01' }] }), 'clearing_account_is_bank');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_clearing_day').get().n, 0, 'nothing is stored');
  // A provider whose balance the company keeps as a bank account.
  must(settingsSet(t.ctx, { key: 'settlement.clearing_on_bank_account', value: 'allow', reason: 'Testfall (erfunden)', idempotencyKey: key() }));
  must(template(t, 'Bk'));
});
test('39: two changes on one day: the later one counts, both stand in the history', () => {
  const t = world(TO); must(template(t, 'A')); post(t, '2026-06-12', 'Bk+50.00 A-50.00');
  change(t, 'B', '2026-11-01'); change(t, 'K', '2026-11-01');
  assert.deepEqual(question(t).days.map((r) => [r.accountNumber, r.from]), [['1095', null], ['1000', '2026-11-01']]);
  assert.deepEqual(t.store.db.prepare('SELECT version, COUNT(*) AS n FROM settlement_clearing_day GROUP BY version ORDER BY version').all().map((r) => [r.version, r.n]), [[1, 2], [2, 2]]);
});
test('40: the days of a list rise', () => {
  const t = world(TO); list(t, 'A B:2026-04-01 K:2026-07-01');
  const r = refused(template(t, 'K', { clearingDays: [{ accountId: t.acc('1095') }, { accountId: t.acc('1096'), from: '2026-08-01' }, { accountId: t.acc('1000'), from: '2026-07-01' }] }), 'clearing_days_not_rising');
  assert.deepEqual([r.from, r.before], ['2026-07-01', '2026-08-01']);
  assert.equal(question(t).days.length, 3);
});
test('41: a change without a day names the last booked one', () => {
  const t = world(TO); must(template(t, 'A')); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp');
  assert.equal(refused(template(t, 'B'), 'clearing_from_required').lastDay, '2026-11-03');
  unconfirmed(t, 'B');
  const r = refused(template(t, 'B', { clearingFrom: '2026-11-20' }), 'clearing_days_required');
  assert.deepEqual(r.proposed.map((x) => [x.accountNumber, x.from]), [['1095', null], ['1096', '2026-11-04']]);
});
test('42: a locked month whose payout figure changes is named, and nothing in it moves', () => {
  const t = world(TO, { realPeriods: true }); must(template(t, 'A')); post(t, '2026-09-20', 'Bk+70.00 A-70.00');
  must(lockPeriod(t.ctx, { period: '2026-09', kind: 'hard', idempotencyKey: key() }));
  const before = entries(t);
  const q = question(t, 'B', { clearingFrom: '2026-09-15' });
  assert.deepEqual(q.closedPeriods, [{ period: '2026-09', payoutsMinor: 7000, thenMinor: 0 }]);
  change(t, 'B', '2026-09-15');
  assert.deepEqual(entries(t), before);
  shows(t, { a: null, marked: { A: 70 } });
});
test('43: the review sums over every account of the source', () => {
  const t = world(TO); must(template(t, 'A')); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp'); change(t, 'B', '2026-11-04');
  const { totals, checks } = must(settlementReview(t.ctx, { settlement: { schema: 'till-settlement/v1', source: ONE, currency: 'CHF', events: G } }));
  assert.equal(totals.turnoverNetMinor, 10000);
  assert.deepEqual([checks.payouts.state, checks.payouts.payouts.map((p) => [p.eventId, p.amountMinor, p.restMinor]), checks.vat.state], ['ok', [['gp', -10378, 0]], 'ok']);
});
test('44: a book without the list is unconfirmed, and asked again', () => {
  const t = world(TO); must(template(t, 'A')); must(feed(t, G)); unconfirmed(t, 'B');
  const [s] = must(getSettlementTemplate(t.ctx, ONE)).templates;
  assert.deepEqual([s.clearingConfirmed, s.clearingDays.map((r) => [r.accountNumber, r.from])], [false, [['1096', null]]]);
  list(t, 'A B:2026-11-02');
  assert.equal(must(getSettlementTemplate(t.ctx, ONE)).templates[0].clearingConfirmed, true);
});
/** 20 000 events took 0.9 s on 24.12.2026 (a year of `turnover_summary`), the import before it a minute: so 3000 here. */
const MANY = Number(process.env.TILL_TEST_CLEARING_EVENTS ?? 3000);
test(`45: ${MANY} sales in 24 payouts are read in time`, () => {
  const t = world(TO); list(t, 'A B:2026-07-01');
  const day = (i) => new Date(Date.UTC(2026, 0, 1 + Math.floor((i * 357) / MANY))).toISOString().slice(0, 10);
  for (let at = 0; at < MANY; at += 1000) must(feed(t, Array.from({ length: 1000 }, (_, i) => ev(`m${at + i}`, 'sale', day(at + i), 10.81, 0.81))));
  for (let i = 0; i < 24; i += 1) post(t, `2026-${String((i % 12) + 1).padStart(2, '0')}-${i < 12 ? '12' : '26'}`, `Bk+9000.00 ${i % 12 < 6 ? 'A' : 'B'}-9000.00`);
  const from = performance.now();
  const got = must(call(t, 'turnover_summary', { from: '2026-01-01', to: '2026-12-31' })).totals.payouts;
  const took = performance.now() - from;
  assert.deepEqual(got, { count: 24, amountMinor: 24 * 900000 });
  assert.ok(took < Number(process.env.TILL_TEST_CLEARING_MS ?? 5000), `the year took ${Math.round(took)} ms`);
});

// --- the store -------------------------------------------------------------------------------------------------------

test('[INVARIANT append-only, idempotent, tenant] a version is never changed, the same key writes nothing again, another company sees nothing', async () => {
  const t = world(TO); must(template(t, 'A')); post(t, '2026-06-12', 'Bk+50.00 A-50.00');
  const input = { ...ONE, clearingAccountId: t.acc('1096'), kinds: templateKinds(t), clearingFrom: '2026-07-01', clearingReason: 'neuer Vertrag (erfunden)', idempotencyKey: 'once' };
  const first = must(setSettlementTemplate(t.ctx, input));
  assert.deepEqual(must(setSettlementTemplate(t.ctx, input)), first);
  const count = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_clearing_day').get().n;
  assert.equal(count(), 2);
  assert.equal(must(template(t, 'B', { clearingFrom: '2026-07-01' })).changed, false, 'the same list is no new version');
  assert.equal(count(), 2);
  assert.throws(() => t.store.db.exec("UPDATE settlement_clearing_day SET starts_on = '2026-08-01' WHERE position = 1"), /append-only/);
  assert.throws(() => t.store.db.exec('DELETE FROM settlement_clearing_day'), /append-only/);
  const { secondWorkspace } = await import('./support.mjs');
  const b = secondWorkspace(t);
  refused(call({ ...t, ctx: b.ctx }, 'settlement_clearing_question', { ...ONE }), 'settlement_template_missing');
  must(setSettlementTemplate(b.ctx, { ...ONE, clearingAccountId: b.acc('1000'), kinds: {}, idempotencyKey: 'other' }));
  assert.deepEqual(must(getSettlementTemplate(b.ctx, ONE)).templates[0].clearingDays.map((r) => r.from), [null]);
  assert.equal(refused(setSettlementTemplate(b.ctx, { ...ONE, clearingAccountId: b.acc('1000'), clearingDays: [{ accountId: t.acc('1095') }, { accountId: b.acc('1000'), from: '2026-07-01' }], kinds: {}, idempotencyKey: 'theirs' }), 'invalid_account').reason, 'no_such_account');
});
