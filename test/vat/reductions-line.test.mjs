/**
 * A07 §15, `vat.reductions_line`: an Entgeltsminderung inside Ziffer 200 (default) or on its own line, Ziffer 235.
 *
 * The figures are computed by hand from the invented amounts in `reductions-line-world.mjs`:
 *   credit note 250.00 net (tax 20.25), Skonto 20.00 (1.62), loss 181.00 gross = 167.44 net + 13.56, and of the
 *   credited three-code invoice the taxable 300.00 (24.30). Together 737.44 net, 797.17 with the tax (Saldo).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { markVatPeriodFiled, setSaldoDeclarationBasis } from '../../dist/core/vat/index.js';
import { vatPeriodChecks } from '../../dist/core/vat/dueExtension.js';
import { exportVatBookings } from '../../dist/core/vat/bookingsTable.js';
import { exportVatReturnEch0217, mapReturnToEch0217 } from '../../dist/core/vat/ech0217.js';
import { lockPeriod, reopenMonth, softCloseMonth, unlockPeriod } from '../../dist/core/ledger/periods.js';
import { vatAnnualReconciliation } from '../../dist/core/accruals/annualReconciliation.js';
import { returnHashOf } from '../../dist/core/checklists/hash.js';
import { updateCompanyProfile } from '../../dist/core/setup/companyProfile.js';
import { settingsReset, settingsSet } from '../../dist/core/settings/index.js';
import { bookBankLine } from '../../dist/core/banking/index.js';
import { allocatePayment, recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { issueInvoice, secondWorkspace } from '../payments/support.mjs';
import { importLines, world } from '../banking/bank-inbox-support.mjs';
import { loadSchemas, validateXml } from './ech0217-xsd.mjs';
import { Q3, Q4, base, book, cancel, credit, invoice, manual, mixedBook, must, pay, perEntry, ret, setLine, turnover, undoEntry, undoPayment } from './reductions-line-world.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/ech0217/', import.meta.url));
const SCHEMA = loadSchemas(readdirSync(FIXTURES).filter((f) => f.endsWith('.xsd')).sort().map((f) => FIXTURES + f));

const MOVES = new Set(['200', '235', '289']);
const TURNOVER = new Set(['200', '220', '221', '230', '235', '289', '299']);
/** The payload without the three lines the setting may change. */
const rest = (r) => ({ ...r, lines: r.lines.filter((l) => !MOVES.has(l.code)) });

function assertForm(r) {
  const b = (c) => base(r, c) ?? 0;
  assert.equal(b('289'), b('220') + b('221') + b('230') + b('235'), '289 is the sum of its lines');
  assert.equal(b('299'), b('200') - b('289'), '299 = 200 - 289');
}

/** Both returns of one book over one span, checked against each other. Leaves the setting on `in_200`. */
function bothWays(t, span) {
  setLine(t, 'in_200');
  const inside = ret(t, span);
  setLine(t, 'own_line');
  const own = ret(t, span);
  const each = perEntry(t, span);
  setLine(t, 'in_200');
  const eachInside = perEntry(t, span);
  assert.deepEqual(rest(own), rest(inside), '299, every rate line, the tax, the bridge and the amount due');
  assert.equal(base(inside, '235'), null);
  assert.equal(base(own, '200') - (base(own, '235') ?? 0), base(inside, '200'), '200 rises by exactly 235');
  assertForm(inside);
  assertForm(own);
  assert.deepEqual(rest(each), rest(eachInside), 'the figures per booking of every other line');
  for (const l of each.lines.filter((x) => TURNOVER.has(x.code))) {
    const sum = Object.values(l.entryFigures).reduce((s, f) => s + f.baseMinor, 0);
    assert.equal(sum, l.baseMinor, `Ziffer ${l.code}: the bookings add up`);
  }
  return { inside, own };
}

// --- the default is today's return ------------------------------------------------------------------

// Recorded from the build BEFORE this setting existed (the same book, the same verbs). A checklist run binds
// this hash to a filed return, so a default payload that moves would make filed evidence read stale.
const BEFORE = {
  effektiv: 'ddc0d2244734dd97a61f800ff693be6a174c285d46067e5b425972153e072653',
  saldo: '3f85a90d0958c393cdcb056cae2dcb113b6788a03b073bf4416a0186679ade5b',
};

for (const method of ['effektiv', 'saldo']) {
  test(`[INVARIANT] ${method}: the default return of a mixed book is byte for byte the one from before the setting`, () => {
    const { t } = mixedBook({ method });
    const untouched = ret(t, Q3);
    assert.equal(returnHashOf(untouched), BEFORE[method]);
    setLine(t, 'own_line');
    assert.notEqual(returnHashOf(ret(t, Q3)), BEFORE[method]);
    must(settingsReset(t.ctx, { key: 'vat.reductions_line', idempotencyKey: 'back' }), 'reset');
    assert.equal(JSON.stringify(ret(t, Q3)), JSON.stringify(untouched));
  });
}

// --- what goes to 235, by hand ----------------------------------------------------------------------

test('effektiv: credit note, Skonto, loss and the taxable part of a credit note go to 235; the rest stays net', () => {
  const { t } = mixedBook();
  const { inside, own } = bothWays(t, Q3);
  assert.deepEqual(turnover(inside), { 200: 873256, 220: 70000, 221: 20000, 230: 30000, 289: 120000, 299: 753256 });
  assert.deepEqual(turnover(own), { 200: 947000, 220: 70000, 221: 20000, 230: 30000, 235: 73744, 289: 193744, 299: 753256 });
  const codes = own.lines.map((l) => l.code);
  assert.ok(codes.indexOf('230') < codes.indexOf('235') && codes.indexOf('235') < codes.indexOf('289'), codes.join());
  assert.equal(own.lines.find((l) => l.code === '235').entryIds.length, 4, 'only the bookings with a reduction');
});

test('Saldo: the same with the gross amounts Ziffer 200 uses there', () => {
  const { t } = mixedBook({ method: 'saldo' });
  const { own } = bothWays(t, Q3);
  assert.deepEqual(turnover(own), { 200: 1009037, 220: 70000, 221: 20000, 230: 30000, 235: 79717, 289: 199717, 299: 809320 });
});

test('Saldo with two rates, everything at the highest (Art. 88 Abs. 6): the base stays Ziffer 299', () => {
  const t = book({ method: 'saldo', saldoRates: [{ rateBp: 620 }, { rateBp: 530 }] });
  credit(t, '2026-07-10', invoice(t, '2026-07-02', [[100000, 'UST81'], [20000, 'EXPORT0']]), 25000);
  must(setSaldoDeclarationBasis(t.ctx, { taxPeriod: '2026', basis: 'highest_rate', idempotencyKey: 'hi' }), 'basis');
  const { own } = bothWays(t, Q3);
  assert.equal(base(own, '323'), base(own, '299'));
});

test('only exempt and zero-rated supplies are reduced: no Ziffer 235, both ways are the same return', () => {
  const t = book();
  const inv = invoice(t, '2026-07-02', [[50000, 'EXPORT0'], [40000, 'AUSGENOMMEN'], [30000, 'AUSLAND0']]);
  credit(t, '2026-07-03', inv);
  invoice(t, '2026-07-04', [[1000, 'EXPORT0']]);
  const { inside, own } = bothWays(t, Q3);
  assert.equal(JSON.stringify(own), JSON.stringify(inside));
});

test('stays in 200: a cancelled sale, a hand booking that takes turnover off, the reversal of a hand booking', () => {
  const t = book();
  cancel(t, '2026-07-10', invoice(t, '2026-07-02', [[60000, 'UST81']]));
  manual(t, '2026-07-03', -5000);
  undoEntry(t, '2026-07-05', manual(t, '2026-07-04', 8000).entryId);
  const { own } = bothWays(t, Q3);
  assert.deepEqual(turnover(own), { 200: -5000, 299: -5000 });
});

test('stays in 200: an Anzahlung taxed on receipt and its clearing against the invoice', () => {
  const t = world();
  const set = (key, value) => must(settingsSet(t.ctx, { key, value, reason: 'Art. 40 MWSTG', idempotencyKey: `set-${key}` }), key);
  set('bank.anzahlung_vat', true);
  set('vat.reductions_line', 'own_line');
  const line = importLines(t, { statementId: 'z235', from: '2026-09-01', to: '2026-09-30', entries: [{ ref: 'AN', amountMinor: 108100, cd: 'CRDT', date: '2026-09-20', name: 'Muster AG', ustrd: 'Anzahlung Projekt' }] }).lines['AN'];
  const got = must(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'b' }), 'book');
  assert.deepEqual(turnover(ret(t, Q3)), { 200: 100000, 299: 100000 });
  const q4 = t.at('2026-10-05T09:00:00.000Z');
  const inv = issueInvoice(q4, { contactId: t.customerId, key: 'inv-q4' });
  must(allocatePayment(q4, { paymentId: got.paymentId, allocations: [{ documentId: inv.id, amountMinor: inv.totalMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'apply' }), 'apply');
  // The invoice's 1'000.00 and the clearing's minus 1'000.00 meet in 200: the clearing is no reduction.
  assert.deepEqual(turnover(ret(t, Q4)), { 200: 0, 299: 0 });
});

test('empty: a period without a reduction has no Ziffer 235, a period without a booking neither', () => {
  const t = book();
  invoice(t, '2026-07-02', [[60000, 'UST81']]);
  assert.deepEqual(turnover(bothWays(t, Q3).own), { 200: 60000, 299: 60000 });
  assert.deepEqual(turnover(bothWays(t, Q4).own), { 200: 0, 299: 0 });
});

// --- taking a reduction back ------------------------------------------------------------------------

test('a reduction taken back in the next period comes off 235 there, which is then negative; 200 stays 0', () => {
  const t = book();
  const a = invoice(t, '2026-07-02', [[100000, 'UST81']]);
  const b = invoice(t, '2026-07-02', [[100000, 'UST81']]);
  const c = invoice(t, '2026-07-02', [[100000, 'UST81']]);
  const cn = credit(t, '2026-07-10', a, 25000);
  const skonto = pay(t, '2026-07-20', b, { amountMinor: 105938, skontoMinor: 2000 });
  pay(t, '2026-07-21', c, { amountMinor: 90000, writeOffMinor: 18100 });
  assert.equal(base(bothWays(t, Q3).own, '235'), 25000 + 2000 + 16744);

  cancel(t, '2026-10-05', cn);
  assert.deepEqual(turnover(bothWays(t, Q4).own), { 200: 0, 235: -25000, 289: -25000, 299: 25000 });
  undoPayment(t, '2026-10-06', skonto);
  assert.equal(base(bothWays(t, Q4).own, '235'), -27000);
  // The loss comes back in cash (Art. 41 Abs. 1 the other way round).
  const back = pay(t, '2026-10-07', c, { amountMinor: 0, recoveryMinor: 18100 }, 18100);
  assert.deepEqual(turnover(bothWays(t, Q4).own), { 200: 0, 235: -43744, 289: -43744, 299: 43744 });
  // And the return of the loss is undone again: a mirror of a line that is itself a return.
  undoPayment(t, '2026-10-08', back);
  assert.equal(base(bothWays(t, Q4).own, '235'), -27000);
});

test('taken back inside the same period, 235 is gone and 200 is the plain turnover', () => {
  const t = book();
  const a = invoice(t, '2026-07-02', [[100000, 'UST81']]);
  cancel(t, '2026-07-12', credit(t, '2026-07-10', a, 25000));
  assert.deepEqual(turnover(bothWays(t, Q3).own), { 200: 100000, 299: 100000 });
});

test('one payment entry with a Skonto on one invoice and a loss on another: each line finds 235, and comes off it again', () => {
  const t = book();
  const a = invoice(t, '2026-07-02', [[100000, 'UST81']]);
  const b = invoice(t, '2026-07-02', [[100000, 'UST26']]);
  const p = must(
    recordPayment(t.on('2026-07-20'), {
      direction: 'incoming',
      date: '2026-07-20',
      amountMinor: 105938 + 92600,
      bankAccountId: t.bankId,
      allocations: [
        { documentId: a.id, amountMinor: 105938, skontoMinor: 2000 },
        { documentId: b.id, amountMinor: 92600, writeOffMinor: 10000 },
      ],
      intent: PAYMENT_INTENTS.record,
      idempotencyKey: 'both',
    }),
    'one payment',
  );
  // 100.00 gross at 2.6 %: 10000 * 260 / 10260 = 253.41, so 97.47 net.
  assert.equal(base(bothWays(t, Q3).own, '235'), 2000 + 9747);
  undoPayment(t, '2026-10-02', p);
  assert.deepEqual(turnover(bothWays(t, Q4).own), { 200: 0, 235: -11747, 289: -11747, 299: 11747 });
});

// --- random books -----------------------------------------------------------------------------------

/** A small seeded generator (mulberry32), so a failing book can be rebuilt from its seed. */
function rng(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const CODES = ['UST81', 'UST81', 'UST26', 'EXPORT0', 'AUSLAND0', 'AUSGENOMMEN'];

/** Books a random run of sales, credit notes, payments with Skonto or loss, and their undoing; answers what 235 must be. */
function randomBook(seed, method) {
  const r = rng(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const between = (lo, hi) => lo + Math.floor(r() * (hi - lo));
  const day = (from) => {
    const at = new Date(Date.parse(`${from}T00:00:00Z`) + between(0, 12) * 86_400_000).toISOString().slice(0, 10);
    return at > '2026-12-31' ? '2026-12-31' : at;
  };
  const t = book({ method });
  const saldo = method === 'saldo';
  const expected = { Q3: 0, Q4: 0 };
  // The tax of a line, rounded as the engine books it: half up on a positive amount.
  const add = (date, net, tax) => {
    expected[date < '2026-10-01' ? 'Q3' : 'Q4'] += net + (saldo ? tax : 0);
  };
  const RATE = { UST81: 810, UST26: 260 };
  let date = '2026-07-02';
  let reductions = 0;
  for (let i = 0; i < 14; i += 1) {
    date = day(date);
    const code = pick(CODES);
    const net = between(1000, 900000);
    const act = pick(['sale', 'mixed', 'credit', 'credit', 'skonto', 'loss', 'cancel', 'manual']);
    if (act === 'manual') {
      manual(t, date, r() < 0.5 ? net : -net);
      continue;
    }
    if (act === 'mixed') {
      const lines = CODES.slice(1).map((c) => [between(1000, 90000), c]);
      const inv = invoice(t, date, lines);
      date = day(date);
      credit(t, date, inv);
      for (const [n, c] of lines) if (RATE[c] !== undefined) add(date, n, Math.round((n * RATE[c]) / 10000));
      reductions += 1;
      continue;
    }
    const inv = invoice(t, date, [[net, code]]);
    if (act === 'sale') continue;
    date = day(date);
    if (act === 'cancel') {
      cancel(t, date, inv);
      continue;
    }
    const bp = RATE[code] ?? 0;
    const taxOf = (n) => Math.round((n * bp) / 10000);
    const gross = net + taxOf(net);
    let undo;
    let part;
    let tax;
    if (act === 'credit') {
      part = between(1, net);
      tax = taxOf(part);
      const cn = credit(t, date, inv, part);
      undo = (d) => cancel(t, d, cn);
    } else if (act === 'skonto') {
      part = between(1, Math.max(2, Math.floor(net / 10)));
      tax = taxOf(part);
      const p = pay(t, date, inv, { amountMinor: gross - part - tax, skontoMinor: part });
      undo = (d) => undoPayment(t, d, p);
    } else {
      const lost = between(1, gross);
      tax = Math.round((lost * bp) / (10000 + bp));
      part = lost - tax;
      const p = pay(t, date, inv, { amountMinor: gross - lost, writeOffMinor: lost });
      undo = (d) => (r() < 0.5 ? undoPayment(t, d, p) : pay(t, d, inv, { amountMinor: 0, recoveryMinor: lost }, lost));
    }
    reductions += 1;
    if (bp > 0) add(date, part, tax);
    if (r() < 0.4) {
      date = day(date);
      undo(date);
      if (bp > 0) add(date, -part, -tax);
    }
  }
  return { t, expected, reductions };
}

for (const method of ['effektiv', 'saldo']) {
  test(`[INVARIANT] ${method}, random books: 299, every rate, the tax and the amount due are the same both ways, 299 = 200 - 289, bookings add up`, () => {
    let reductions = 0;
    for (let seed = 1; seed <= 20; seed += 1) {
      const b = randomBook(seed, method);
      reductions += b.reductions;
      for (const [q, span] of [['Q3', Q3], ['Q4', Q4]]) {
        const { own } = bothWays(b.t, span);
        assert.equal(base(own, '235') ?? 0, b.expected[q], `seed ${seed} ${q}: 235 holds the reductions of the taxable supplies`);
      }
    }
    assert.ok(reductions > 60, `the books hold reductions (${reductions})`);
  });
}

// --- a filed period never moves ---------------------------------------------------------------------

const file = (ctx, period, k = period) => must(markVatPeriodFiled(ctx, { period, idempotencyKey: `file-${k}` }), 'file');
const JAN = '2027-01-15';

test('[INVARIANT] a filed period keeps the way it was filed, whatever the setting says later', () => {
  for (const [filedAs, later] of [['in_200', 'own_line'], ['own_line', 'in_200']]) {
    const { t } = mixedBook();
    credit(t, '2026-10-05', invoice(t, '2026-10-04', [[50000, 'UST81']]), 10000);
    setLine(t, filedAs);
    const before = JSON.stringify(ret(t, Q3));
    file(t.on(JAN), '2026-Q3');
    assert.equal(JSON.stringify(ret(t, Q3)), before, 'filing itself changes no figure');
    setLine(t, later);
    assert.equal(JSON.stringify(ret(t, Q3)), before, `filed ${filedAs}`);
    assert.equal(base(ret(t, Q4), '235'), later === 'own_line' ? 10000 : null, 'the open quarter follows the setting');
    // Filing again under the other setting changes nothing: the seal stands.
    file(t.on(JAN), '2026-Q3', 'again');
    assert.equal(JSON.stringify(ret(t, Q3)), before);
    // A span over both is the sum of its periods.
    const both = ret(t, { periodStart: Q3.periodStart, periodEnd: Q4.periodEnd });
    for (const z of ['200', '235', '289', '299']) {
      assert.equal(base(both, z) ?? 0, (base(ret(t, Q3), z) ?? 0) + (base(ret(t, Q4), z) ?? 0), `Ziffer ${z}`);
    }
    assertForm(both);
  }
});

test('[INVARIANT] a filing from before the setting (no value stored) reads in_200', () => {
  const { t } = mixedBook();
  file(t.on(JAN), '2026-Q3');
  t.store.db.prepare('UPDATE period_lock SET vat_reductions_line = NULL WHERE workspace_id = ?').run(t.workspaceId);
  setLine(t, 'own_line');
  assert.equal(returnHashOf(ret(t, Q3)), BEFORE.effektiv);
});

test('a filed month closed and reopened by a person keeps what it was filed with', () => {
  const { t } = mixedBook();
  setLine(t, 'own_line');
  must(softCloseMonth(t.ctx, { period: '2026-07', idempotencyKey: 'soft-first' }), 'closed before the filing');
  file(t.on(JAN), '2026-Q3');
  const filed = JSON.stringify(ret(t, Q3));
  setLine(t, 'in_200');
  must(reopenMonth(t.ctx, { period: '2026-07', idempotencyKey: 'open-july' }), 'reopen');
  must(lockPeriod(t.ctx, { period: '2026-08', kind: 'hard', reason: 'treuhaender_review', idempotencyKey: 'own' }), 'own lock');
  must(unlockPeriod(t.ctx, { period: '2026-08', idempotencyKey: 'own-off' }), 'own lock off');
  assert.equal(JSON.stringify(ret(t, Q3)), filed);
  const stored = t.store.db.prepare('SELECT DISTINCT vat_reductions_line AS v FROM period_lock WHERE workspace_id = ?').all(t.workspaceId);
  assert.deepEqual(stored.map((r) => r.v), ['own_line']);
});

test('a lock that is no filing stores no value, and the month follows the setting', () => {
  const { t } = mixedBook();
  must(lockPeriod(t.ctx, { period: '2026-07', kind: 'hard', reason: 'treuhaender_review', idempotencyKey: 'l' }), 'lock');
  assert.equal(t.store.db.prepare('SELECT vat_reductions_line AS v FROM period_lock').get().v, null);
  setLine(t, 'own_line');
  assert.equal(base(ret(t, Q3), '235'), 73744);
});

// --- isolation --------------------------------------------------------------------------------------

test('[INVARIANT] workspace isolation: the setting, the filing and the reductions of one workspace never reach another', () => {
  const { t } = mixedBook();
  const other = secondWorkspace(t);
  const o = { ...t, ctx: other.ctx, workspaceId: other.workspaceId, acc: other.acc, bankId: other.bankId, customerId: other.customerId, on: () => other.ctx };
  credit(o, '2026-07-10', invoice(o, '2026-07-02', [[40000, 'UST81']]), 10000);
  const theirs = JSON.stringify(ret(o, Q3));
  setLine(t, 'own_line');
  file(t.on(JAN), '2026-Q3');
  assert.equal(JSON.stringify(ret(o, Q3)), theirs, 'their return did not move');
  setLine(o, 'own_line');
  assert.equal(base(ret(o, Q3), '235'), 10000, 'their own reduction only');
  assert.equal(base(ret(t, Q3), '235'), 73744, 'ours only');
  // A credit note of theirs that names our entry (no verb writes this) puts nothing of ours on 235.
  t.store.db.prepare("UPDATE document SET posted_entry_id = NULL WHERE workspace_id = ? AND type = 'credit_note'").run(t.workspaceId);
  t.store.db
    .prepare("UPDATE document SET posted_entry_id = (SELECT id FROM journal_entry WHERE workspace_id = ? AND source = 'credit_note' LIMIT 1) WHERE workspace_id = ? AND type = 'credit_note'")
    .run(t.workspaceId, other.workspaceId);
  assert.equal(base(ret(t, Q3), '235'), 2000 + 16744);
});

// --- the readers ------------------------------------------------------------------------------------

test('eCH-0217: 235 is reductionOfConsideration and the file validates, for a negative one too', () => {
  const amountIn = (xml) => /reductionOfConsideration>(-?[\d.]+)</.exec(xml)?.[1];
  const { t, cn } = mixedBook();
  must(updateCompanyProfile(t.ctx, { uid: 'CHE-116.281.271' }), 'profile');
  cancel(t, '2026-10-05', cn);
  assert.equal(amountIn(must(exportVatReturnEch0217(t.ctx, Q3), 'default').xml), undefined, 'no element by default');
  setLine(t, 'own_line');
  for (const [span, amount] of [[Q3, '737.44'], [Q4, '-250.00']]) {
    const out = must(exportVatReturnEch0217(t.ctx, span), 'export');
    assert.deepEqual(validateXml(out.xml, SCHEMA).errors, []);
    assert.equal(amountIn(out.xml), amount);
  }

  // Saldo from 2025 needs the ESTV's Tätigkeitscode, which no book holds yet: the mapping is judged with one given.
  const s = mixedBook({ method: 'saldo' }).t;
  setLine(s, 'own_line');
  const r = ret(s, { periodStart: '2026-07-01', periodEnd: '2026-12-31' });
  const payload = { ...r, lines: r.lines.map((l) => (l.code === '323' ? { ...l, activityId: '00123' } : l)) };
  const out = must(mapReturnToEch0217(payload, { uid: 'CHE116281271', organisationName: 'Muster Grafik GmbH', generationTime: s.ctx.clock.now() }), 'map');
  assert.deepEqual(validateXml(out.xml, SCHEMA).errors, []);
  assert.equal(amountIn(out.xml), '797.17');
});

test('the drill of Ziffer 235 lists and sums its bookings, and carries no tax figure', () => {
  const { t } = mixedBook();
  setLine(t, 'own_line');
  const d = must(vatPeriodChecks(t.ctx, { ...Q3, code: '235' }), 'drill');
  assert.equal(d.drill.total, 4);
  assert.deepEqual(d.drill.sum, { baseMinor: 73744, taxMinor: null });
  assert.equal(d.ziffern['235'].length, 4);
  const all = must(vatPeriodChecks(t.ctx, { ...Q3, code: '200', limit: 200 }), 'drill 200');
  assert.equal(all.drill.sum.baseMinor, 947000);
  assert.equal(must(vatPeriodChecks(t.ctx, { ...Q3, code: '299' }), 'drill 299').drill.sum.baseMinor, 753256);
});

test('the table of the bookings lists a reduction on 235 and adds up to every turnover Ziffer, both ways', () => {
  for (const method of ['effektiv', 'saldo']) {
    const { t } = mixedBook({ method });
    for (const way of ['in_200', 'own_line']) {
      setLine(t, way);
      const table = must(exportVatBookings(t.ctx, Q3), 'table');
      const sums = Object.fromEntries(table.sums.map((s) => [s.code, s.baseMinor]));
      const form = turnover(ret(t, Q3));
      for (const code of ['200', '220', '221', '230', '235']) assert.equal(sums[code] ?? null, form[code] ?? null, `${method} ${way} ${code}`);
      assert.equal(table.sums.find((s) => s.code === '235')?.taxMinor ?? null, null, 'a reduction carries no tax of its own on 235');
    }
    const only = must(exportVatBookings(t.ctx, { ...Q3, code: '235' }), 'table of 235');
    assert.equal(only.rows, 4, 'credit note, Skonto, loss and the taxable part of a credit note');
  }
});

test('the Umsatzabstimmung takes Ziffer 235 back in by name, so its difference is the same both ways', () => {
  const { t } = mixedBook();
  credit(t, '2026-10-05', invoice(t, '2026-10-04', [[50000, 'UST81']]), 10000);
  const inside = must(vatAnnualReconciliation(t.ctx, { year: '2026' }), 'inside').umsatz;
  assert.ok(!inside.adjustments.some((a) => a.kind === 'vat_reductions'));
  // Q3 is filed the old way, Q4 stays open and shows its own line: only Q4's reduction is taken back in.
  file(t.on(JAN), '2026-Q3');
  setLine(t, 'own_line');
  const mixed = must(vatAnnualReconciliation(t.ctx, { year: '2026' }), 'mixed');
  assert.deepEqual(mixed.umsatz.adjustments.filter((a) => a.kind === 'vat_reductions'), [
    { kind: 'vat_reductions', accountNumber: null, formLine: '235', amountMinor: 10000 },
  ]);
  assert.equal(mixed.umsatz.differenceMinor, inside.differenceMinor);
  assert.equal(mixed.umsatz.declaredZiffer200Minor, inside.declaredZiffer200Minor + 10000);
  assert.deepEqual(mixed.periods.map((p) => p.ziffer235Minor), [undefined, undefined, undefined, 10000]);
});
