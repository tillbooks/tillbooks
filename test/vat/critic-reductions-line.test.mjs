/**
 * The independent critic's own attack on `vat.reductions_line` (A07 §15). Report:
 * `docs/specs/critic/D324-vat-form-line-235-critic.md`. Nothing here reads the product's idea of a reduction: the second
 * calculator below knows which entries the test itself booked as one, and adds up raw journal rows. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { createCreditNote, createDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { PAYMENT_INTENTS, allocatePayment, recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import { reopenMonth, unlockPeriod } from '../../dist/core/ledger/periods.js';
import { configureVat, markVatPeriodFiled, setSaldoDeclarationBasis } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { exportVatBookings } from '../../dist/core/vat/bookingsTable.js';
import { vatPeriodChecks } from '../../dist/core/vat/dueExtension.js';
import { exportVatReturnEch0217 } from '../../dist/core/vat/ech0217.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { updateCompanyProfile } from '../../dist/core/setup/companyProfile.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { secondWorkspace, seedRate, setup } from '../payments/support.mjs';
import { loadSchemas, validateXml } from './ech0217-xsd.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/ech0217/', import.meta.url));
const SCHEMA = loadSchemas(readdirSync(FIXTURES).filter((f) => f.endsWith('.xsd')).sort().map((f) => FIXTURES + f));
const FRONT = new Set(['200', '220', '221', '230', '235', '289', '299']);

function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}
let n = 0;
const key = () => `crit235-${(n += 1)}`;
const span = (from, to, year = 2026) => ({ periodStart: `${year}-${from}`, periodEnd: `${year}-${to}` });
const Q1 = span('01-01', '03-31');
const Q2 = span('04-01', '06-30');
const YEAR = span('01-01', '12-31');

/** A book opened on 02.01.2026, with a euro rate every six days. `red`: the entries this file booked as a reduction. */
function world(mode = 'effektiv', location) {
  const t = setup({ at: '2026-01-02T08:00:00.000Z', realPeriods: true, ...(location !== undefined ? { location } : {}) });
  const saldo = { method: 'saldo', timing: 'soll', registered: true };
  if (mode === 'saldo') must(configureVat(t.ctx, { ...saldo, saldoRates: [{ rateBp: 620 }], idempotencyKey: 'cfg' }), 'saldo');
  if (mode === 'saldo2' || mode === 'saldo2 highest') {
    const saldoActivities = [
      { activityId: 'a', name: 'Beratung', rateBp: 620, accounts: ['3200', '3800', '3805'] },
      { activityId: 'b', name: 'Handel', rateBp: 370, accounts: ['3000', '3400'] },
    ];
    must(configureVat(t.ctx, { ...saldo, saldoRates: [{ rateBp: 620 }, { rateBp: 370 }], saldoActivities, idempotencyKey: 'cfg' }), 'two rates');
    if (mode === 'saldo2 highest') must(setSaldoDeclarationBasis(t.ctx, { taxPeriod: '2026', basis: 'highest_rate', idempotencyKey: 'hi' }), 'Art. 88 Abs. 6');
  }
  must(updateCompanyProfile(t.ctx, { uid: 'CHE-116.281.271' }), 'profile');
  must(settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'Test', idempotencyKey: key() }), 'advances carry VAT');
  for (let i = 0; i < 61; i += 1) {
    const asOf = new Date(Date.parse('2026-01-01') + i * 6 * 864e5).toISOString().slice(0, 10);
    seedRate(t.at(`${asOf}T08:00:00.000Z`), { currency: 'EUR', rate: `0.${9100 + ((i * 137) % 700)}`, asOf });
  }
  return { ...t, red: new Set(), on: (day) => t.at(`${day}T08:00:00.000Z`, { realPeriods: true }) };
}
const set = (t, value, ctx = t.ctx) => must(settingsSet(ctx, { key: 'vat.reductions_line', value, idempotencyKey: key() }), value);
const entryOf = (t, documentId) => t.store.db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(documentId).e;
const totalOf = (t, documentId) => t.store.db.prepare('SELECT total_minor AS m FROM document WHERE id = ?').get(documentId).m;
const mirrorOf = (t, entryId) => t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(entryId).id;

const issue = (ctx, documentId) => must(transitionDocument(ctx, { documentId, to: 'issued', idempotencyKey: key() }), 'issue').document;
function sale(t, day, lines, currency) {
  const ctx = t.on(day);
  const input = {
    type: 'invoice',
    contactId: t.customerId,
    lines: lines.map(([unitPriceMinor, taxCode, supplyDate], i) => ({ description: `Position ${i + 1}`, unitPriceMinor, taxCode, ...(supplyDate !== undefined ? { supplyDate } : {}) })),
    idempotencyKey: key(),
    ...(currency !== undefined ? { currency } : {}),
  };
  return issue(ctx, must(createDocument(ctx, input), 'invoice').document.id);
}
/** A credit note, noted as a reduction. */
function credit(t, day, invoice, amountMinor) {
  const how = amountMinor === undefined ? { mode: 'full' } : { mode: 'partial', amountMinor };
  const made = must(createCreditNote(t.on(day), { fromInvoiceId: invoice.id, ...how, idempotencyKey: key() }), 'credit note');
  const doc = issue(t.on(day), made.document.id);
  t.red.add(entryOf(t, doc.id));
  return doc;
}
function cancel(t, day, doc) {
  must(transitionDocument(t.on(day), { documentId: doc.id, to: 'cancelled', idempotencyKey: key() }), 'cancel');
  const entry = entryOf(t, doc.id);
  if (t.red.has(entry)) t.red.add(mirrorOf(t, entry));
}
/** A payment; `reduces` says whether this file counts its coded lines as a reduction. */
function pay(t, day, allocations, amountMinor, { currency, reduces = true } = {}) {
  const p = must(
    recordPayment(t.on(day), {
      direction: 'incoming', date: day, amountMinor, bankAccountId: t.bankId, allocations, intent: PAYMENT_INTENTS.record, idempotencyKey: key(),
      ...(currency !== undefined ? { currency } : {}),
    }),
    'pay',
  );
  if (reduces) t.red.add(p.entryId);
  return p;
}
function undo(t, day, p) {
  must(reversePayment(t.on(day), { paymentId: p.paymentId, date: day, intent: PAYMENT_INTENTS.reverse, idempotencyKey: key() }), 'undo');
  if (t.red.has(p.entryId)) t.red.add(mirrorOf(t, p.entryId));
}

// --- the second calculator ----------------------------------------------------------------------------

const KIND = { UST81: 'taxed', UST26: 'taxed', UST38: 'taxed', EXPORT0: '220', AUSLAND0: '221', AUSGENOMMEN: '230' };

/** The turnover block and the booked tax from raw rows and this file's own list of reductions. */
function byHand(t, { periodStart, periodEnd }, own, saldo) {
  const rows = t.store.db
    .prepare(
      `SELECT e.id AS entry, a.number AS account, l.tax_code AS code, l.base_credit_minor - l.base_debit_minor AS net
         FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date BETWEEN ? AND ?`,
    )
    .all(t.workspaceId, periodStart, periodEnd);
  const form = { 200: 0, 220: 0, 221: 0, 230: 0, 235: 0 };
  let tax = 0;
  for (const entry of new Set(rows.map((r) => r.entry))) {
    const lines = rows.filter((r) => r.entry === entry);
    const vat = lines.filter((r) => r.account === '2200').reduce((s, r) => s + r.net, 0);
    tax += vat;
    let taxed = saldo && lines.some((r) => KIND[r.code] === 'taxed') ? vat : 0;
    for (const r of lines) {
      const kind = KIND[r.code];
      if (kind === 'taxed') taxed += r.net;
      else if (kind !== undefined) {
        form[200] += r.net;
        form[kind] += r.net;
      }
    }
    if (own && t.red.has(entry)) form[235] -= taxed;
    else form[200] += taxed;
  }
  form[289] = form[220] + form[221] + form[230] + form[235];
  form[299] = form[200] - form[289];
  return { form, tax };
}
const base = (r, code) => r.lines.find((l) => l.code === code)?.baseMinor ?? 0;
const formOf = (r) => Object.fromEntries([...FRONT].map((c) => [c, base(r, c)]));
const ret = (t, s, ctx = t.ctx) => must(computeVatReturn(ctx, s), 'return');

/** Both ways against the second calculator; under `own_line` also the table, the drill and the file. Answers the default return. */
function judge(t, s, mode, tag) {
  const saldo = mode !== 'effektiv';
  set(t, 'in_200');
  const inside = computeVatReturn(t.ctx, s);
  set(t, 'own_line');
  const own = computeVatReturn(t.ctx, s);
  if (!inside.ok) {
    assert.deepEqual(own, inside, `${tag}: refused the same way`);
    return inside;
  }
  const rest = (r) => ({ ...r, lines: r.lines.filter((l) => !['200', '235', '289'].includes(l.code)) });
  assert.deepEqual(rest(own), rest(inside), `${tag}: 299, every line below, the tax and the amount due`);
  assert.deepEqual(formOf(inside), byHand(t, s, false, saldo).form, `${tag}: in_200`);
  const hand = byHand(t, s, true, saldo);
  assert.deepEqual(formOf(own), hand.form, `${tag}: own_line`);
  if (!saldo) assert.equal(own.totalTaxDueMinor, hand.tax, `${tag}: tax`);
  const table = must(exportVatBookings(t.ctx, s), 'table');
  for (const code of ['200', '220', '221', '230', '235']) {
    assert.equal(table.sums.find((x) => x.code === code)?.baseMinor ?? 0, base(own, code), `${tag}: table ${code}`);
  }
  for (const line of own.lines.filter((l) => FRONT.has(l.code))) {
    const { drill } = must(vatPeriodChecks(t.ctx, { ...s, code: line.code, limit: 200 }), 'drill');
    assert.equal(drill.sum.baseMinor, line.baseMinor, `${tag}: drill ${line.code}`);
    assert.equal(drill.rows.reduce((sum, r) => sum + (r.baseMinor ?? 0), 0), line.baseMinor, `${tag}: rows of ${line.code}`);
  }
  const file = exportVatReturnEch0217(t.ctx, s);
  if (saldo) return inside; // from 2025 the file needs a Tätigkeitscode no book holds
  assert.deepEqual(validateXml(must(file, 'file').xml, SCHEMA).errors, [], tag);
  const amount = (name) => Math.round(Number(new RegExp(`${name}>(-?[\\d.]+)<`).exec(file.xml)?.[1] ?? 0) * 100);
  assert.deepEqual([amount('totalConsideration'), amount('reductionOfConsideration')], [base(own, '200'), base(own, '235')], `${tag}: file`);
  return inside;
}

// --- random books ---------------------------------------------------------------------------------------

function random(seed) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}
const RATE = { UST81: 810, UST26: 260, UST38: 380 };

function randomBook(seed, mode) {
  const t = world(mode);
  const r = random(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const between = (lo, hi) => lo + Math.floor(r() * (hi - lo));
  let at = Date.parse('2026-01-03');
  const next = () => {
    at = Math.min(at + between(0, 9) * 864e5, Date.parse('2026-12-31'));
    return new Date(at).toISOString().slice(0, 10);
  };
  for (let i = 0; i < 16; i += 1) {
    const act = pick(['sale', 'many codes', 'credit', 'two credits', 'credit undone', 'skonto', 'skonto undone', 'loss', 'recovered', 'declared', 'cancel', 'manual', 'advance', 'both']);
    const currency = r() < 0.3 ? 'EUR' : undefined;
    const code = pick(Object.keys(KIND));
    const net = between(500, 600000);
    const day = next();
    if (act === 'manual') {
      const tax = Math.round(net * 0.081);
      const [bank, other] = r() < 0.5 ? ['debit', 'credit'] : ['credit', 'debit'];
      const lines = [{ account: t.acc('1020'), [bank]: net + tax }, { account: t.acc('3200'), [other]: net, taxCode: 'UST81' }, { account: t.acc('2200'), [other]: tax }];
      const { entryId } = must(postEntry(t.on(day), { date: day, source: 'manual', lines, idempotencyKey: key() }), 'manual');
      const back = next();
      if (r() < 0.4) must(reverseEntry(t.on(back), { entryId, date: back, idempotencyKey: key() }), 'undone');
      continue;
    }
    if (act === 'advance') {
      const p = must(
        recordPayment(t.on(day), {
          direction: 'incoming', date: day, amountMinor: net, bankAccountId: t.bankId, counterpartyKind: 'customer', counterpartyId: t.customerId,
          onAccountKind: 'anzahlung', intent: PAYMENT_INTENTS.record, idempotencyKey: key(),
        }),
        'advance',
      );
      const later = next();
      const inv = sale(t, later, [[net, 'UST81']]);
      must(allocatePayment(t.on(later), { paymentId: p.paymentId, allocations: [{ documentId: inv.id, amountMinor: net }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: key() }), 'cleared');
      continue;
    }
    if (act === 'many codes') {
      const inv = sale(t, day, Object.keys(KIND).map((c) => [between(1000, 90000), c]), currency);
      const cn = credit(t, next(), inv, r() < 0.5 ? undefined : between(100, 5000));
      if (r() < 0.4) cancel(t, next(), cn);
      continue;
    }
    const inv = sale(t, day, [[net, code]], currency);
    const gross = totalOf(t, inv.id);
    const taxOf = (x) => Math.round((x * (RATE[code] ?? 0)) / 10000);
    const later = next();
    if (act === 'credit') credit(t, later, inv, between(1, net));
    if (act === 'two credits') {
      const first = between(1, net - 1);
      credit(t, later, inv, first);
      credit(t, next(), inv, net - first);
    }
    if (act === 'credit undone') cancel(t, next(), credit(t, later, inv, between(1, net)));
    if (act === 'cancel') cancel(t, later, inv);
    if (act === 'skonto' || act === 'skonto undone' || act === 'both') {
      const skontoMinor = between(1, Math.floor(net / 12) + 2);
      const cash = gross - skontoMinor - taxOf(skontoMinor);
      const allocations = [{ documentId: inv.id, amountMinor: cash, skontoMinor }];
      let sum = cash;
      if (act === 'both') {
        const other = sale(t, later, [[between(5000, 90000), pick(Object.keys(RATE))]], currency);
        const lost = between(1, totalOf(t, other.id));
        allocations.push({ documentId: other.id, amountMinor: totalOf(t, other.id) - lost, writeOffMinor: lost });
        sum += totalOf(t, other.id) - lost;
      }
      const p = pay(t, later, allocations, sum, { currency });
      if (act !== 'skonto' && r() < 0.7) undo(t, next(), p);
    }
    if (act === 'loss' || act === 'recovered' || act === 'declared') {
      const lost = between(Math.ceil(gross / 4), gross);
      const none = act === 'declared' ? { writeOffVat: 'none', writeOffReason: 'Test' } : {};
      pay(t, later, [{ documentId: inv.id, amountMinor: gross - lost, writeOffMinor: lost, ...none }], gross - lost, { currency });
      if (act === 'loss' || (act === 'declared' && RATE[code] === undefined)) continue;
      const back = r() < 0.5 ? lost : between(1, lost + 1);
      const how = act === 'declared' ? { writeOffVat: 'declare', writeOffReason: 'Test' } : {};
      const p = pay(t, next(), [{ documentId: inv.id, amountMinor: 0, recoveryMinor: back, ...how }], back, { currency, reduces: act === 'recovered' });
      if (r() < 0.4) undo(t, next(), p);
    }
  }
  return t;
}

// The default returns of these books as the engine of 9c5f6260b computed them on the same rows, before this setting existed.
// Without `settlement`, the finding of the settlement feed, as in `returnHashOf`: it is no figure of the return, and develop
// gave it three more (empty) lists. The same holds for `inputTaxCheck` (V9, the input tax against 1170 and 1171). Taken from the build whose whole payloads still had the hashes of 9c5f6260b.
const BEFORE = {
  effektiv: 'd04b41608c5a9d5f43e9e2072496ff0a9cba436ca70d5fbf7fbd94bcec4a5941',
  saldo: '903a06061460ce5927132b22d3d9cb13d73f3ca8ee4eeb6ea3056d7cf2c6ef3e',
  saldo2: '93941b4440748dd4f8b9210eb62c53bd65b225ad93bccb126d39f33dc2d716fc',
  'saldo2 highest': 'fe7389a9b59045dc5cb2dc7c8cf2cc9445906223ce5d8e953584876cb72a6cef',
};
for (const mode of Object.keys(BEFORE)) {
  test(`random books, ${mode}: both ways equal a second calculator on the form, the table, the drill and the file; the default is the return of before`, () => {
    const seen = createHash('sha256');
    let reduced = 0;
    for (let seed = 1; seed <= 6; seed += 1) {
      const t = randomBook(seed, mode);
      const spans = mode === 'effektiv' ? [Q1, Q2, span('07-01', '09-30'), span('10-01', '12-31'), YEAR] : [span('01-01', '06-30'), span('07-01', '12-31')];
      for (const s of spans) {
        const { settlement: _finding, inputTaxCheck: _inputFinding, ...figures } = judge(t, s, mode, `${mode}, seed ${seed}, ${s.periodStart}`);
        seen.update(JSON.stringify(figures));
        if (byHand(t, s, true, mode !== 'effektiv').form[235] !== 0) reduced += 1;
      }
    }
    assert.ok(reduced >= 6, `the books hold reductions (${reduced})`);
    assert.equal(seen.digest('hex'), BEFORE[mode]);
  });
}

// --- what counts as a reduction ---------------------------------------------------------------------------

test('a loss on an invoice of six codes: only its taxed pieces go to 235, back and forth', () => {
  const t = world();
  const inv = sale(t, '2026-01-05', Object.keys(KIND).map((c, i) => [10000 * (i + 1), c]));
  const gross = totalOf(t, inv.id);
  pay(t, '2026-02-05', [{ documentId: inv.id, amountMinor: gross - 50000, writeOffMinor: 50000 }], gross - 50000);
  judge(t, Q1, 'effektiv', 'lost');
  const own = ret(t, Q1);
  assert.ok(base(own, '235') > 0 && base(own, '235') < 50000, 'the exempt pieces stay net');
  undo(t, '2026-04-20', pay(t, '2026-04-10', [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 20000 }], 20000));
  judge(t, Q2, 'effektiv', 'recovered and undone');
  judge(t, YEAR, 'effektiv', 'year');
});

test('one payment with a Skonto, a recovery that comes off 235 and one that does not: each line on its own Ziffer, and its reversal too', () => {
  const t = world();
  const [a, b, c, d] = [1, 2, 3, 4].map(() => sale(t, '2026-01-05', [[100000, 'UST81']]));
  pay(t, '2026-01-20', [
    { documentId: d.id, amountMinor: 108100 },
    { documentId: b.id, amountMinor: 10810, writeOffMinor: 97290 },
    { documentId: c.id, amountMinor: 10810, writeOffMinor: 97290, writeOffVat: 'none', writeOffReason: 'Test' },
  ], 129720);
  const p = pay(t, '2026-04-10', [
    { documentId: a.id, amountMinor: 105938, skontoMinor: 2000 },
    { documentId: b.id, amountMinor: 0, recoveryMinor: 10810 },
    { documentId: c.id, amountMinor: 0, recoveryMinor: 21620, writeOffVat: 'declare', writeOffReason: 'Test' },
  ], 105938 + 32430);
  set(t, 'own_line');
  // The Skonto 20.00 less the returned loss 100.00 on 235; 200.00 that no return ever took off are turnover.
  assert.deepEqual(formOf(ret(t, Q2)), { 200: 20000, 220: 0, 221: 0, 230: 0, 235: -8000, 289: -8000, 299: 28000 });
  undo(t, '2026-07-10', p);
  assert.deepEqual(formOf(ret(t, span('07-01', '09-30'))), { 200: -20000, 220: 0, 221: 0, 230: 0, 235: 8000, 289: 8000, 299: -28000 });
});

test('a credit note of the old rates cancelled across the change: 235 with its month, the tax on Ziffer 302, whatever the day it reports on', () => {
  const t = setup({ at: '2023-12-01T08:00:00.000Z', realPeriods: true });
  const w = { ...t, red: new Set(), on: (day) => t.at(`${day}T08:00:00.000Z`, { realPeriods: true }) };
  const cn = credit(w, '2023-12-20', sale(w, '2023-12-10', [[100000, 'UST81', '2023-12-10']]), 40000);
  cancel(w, '2024-02-01', cn);
  set(w, 'own_line');
  const r = ret(w, span('01-01', '03-31', 2024));
  assert.deepEqual([base(r, '200'), base(r, '235'), base(r, '299'), base(r, '302'), base(r, '303')], [0, -40000, 40000, 40000, 0]);
  assert.equal(r.totalTaxDueMinor, 3080);
  assert.equal(must(exportVatBookings(w.ctx, span('01-01', '03-31', 2024)), 'table').sums.find((x) => x.code === '235').baseMinor, -40000);
});

test('a reversal between two methods, unanswered and stated both ways: the form foots both ways and only 200, 235 and 289 differ', () => {
  for (const answer of [null, 'supply_day', 'reversal_day']) {
    const t = setup({ at: '2025-12-01T08:00:00.000Z', realPeriods: true });
    const w = { ...t, red: new Set(), on: (day) => t.at(`${day}T08:00:00.000Z`, { realPeriods: true }) };
    must(configureVat(t.ctx, { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoGrant: { validFrom: '2025-01-01' }, idempotencyKey: 's' }), 'saldo');
    must(configureVat(t.ctx, { method: 'effektiv', timing: 'soll', registered: true, methodChange: { validFrom: '2026-01-01' }, idempotencyKey: 'e' }), 'effektiv');
    const cn = credit(w, '2025-12-20', sale(w, '2025-12-10', [[100000, 'UST81']]), 40000);
    cancel(w, '2026-02-01', cn);
    if (answer !== null) {
      const deps = { store: t.store, clock: fixedClock('2026-02-02T08:00:00.000Z'), ids: t.ids, actor: 'user_1', embedder: true };
      must(getAction('state_reversal_method').run(deps, { workspaceId: t.workspaceId, entryId: mirrorOf(t, entryOf(t, cn.id)), answer, idempotencyKey: key() }), answer);
    }
    const inside = ret(w, Q1);
    set(w, 'own_line');
    const own = ret(w, Q1);
    assert.equal(base(own, '299'), base(inside, '299'), `${answer}`);
    assert.equal(own.totalTaxDueMinor, inside.totalTaxDueMinor);
    assert.deepEqual([base(own, '200'), base(own, '235'), base(own, '299')], [0, -base(inside, '200'), base(inside, '200')], `${answer}`);
  }
});

test('refused either way: a return under Ist, a credit note of a credit note, a Skonto on money already booked', () => {
  const t = world();
  const inv = sale(t, '2026-01-05', [[100000, 'UST81']]);
  const cn = credit(t, '2026-01-10', inv, 10000);
  assert.equal(createCreditNote(t.on('2026-01-11'), { fromInvoiceId: cn.id, mode: 'full', idempotencyKey: key() }).ok, false);
  const parked = { direction: 'incoming', date: '2026-01-12', amountMinor: 50000, bankAccountId: t.bankId, counterpartyKind: 'customer', counterpartyId: t.customerId };
  const p = must(recordPayment(t.on('2026-01-12'), { ...parked, onAccountKind: 'guthaben', intent: PAYMENT_INTENTS.record, idempotencyKey: key() }), 'parked');
  const late = allocatePayment(t.on('2026-01-13'), { paymentId: p.paymentId, allocations: [{ documentId: inv.id, amountMinor: 50000, skontoMinor: 1000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: key() });
  assert.equal(late.reason, 'skonto_and_write_off_belong_to_record_payment');
  must(configureVat(t.ctx, { method: 'effektiv', timing: 'ist', registered: true, methodCorrection: { reason: 'Beispiel' }, idempotencyKey: 'ist' }), 'ist');
  const answers = ['in_200', 'own_line'].map((way) => (set(t, way), computeVatReturn(t.ctx, Q1)));
  assert.equal(answers[0].reason, 'ist_timing_not_implemented');
  assert.deepEqual(answers[1], answers[0]);
});

// --- a filed period ---------------------------------------------------------------------------------------

const file = (ctx, period, idempotencyKey = key()) => must(markVatPeriodFiled(ctx, { period, idempotencyKey }), 'file');

/** 1'000.00 sold and 250.00 credited in each of the first three quarters. */
function threeQuarters(t) {
  for (const month of ['02', '05', '08']) credit(t, `2026-${month}-15`, sale(t, `2026-${month}-05`, [[100000, 'UST81']]), 25000);
}

test('[INVARIANT] quarters filed each its own way: no month, quarter, year or reopening ever moves them', () => {
  const t = world();
  threeQuarters(t);
  file(t.on('2026-04-02'), '2026-Q1', 'q1');
  set(t, 'own_line');
  file(t.on('2026-07-02'), '2026-Q2', 'q2');
  const months = [Q1, Q2, span('02-01', '02-28'), span('05-01', '05-31'), span('02-01', '05-31')];
  const before = JSON.stringify(months.map((s) => ret(t, s)));
  for (const way of ['in_200', 'own_line', 'in_200']) {
    set(t, way);
    const late = t.on('2026-10-02');
    file(late, '2026-Q1', 'q1');
    file(late, '2026-Q2');
    for (const period of ['2026-02', '2026-05']) {
      assert.equal(reopenMonth(late, { period, idempotencyKey: key() }).ok, false, 'a filed month does not reopen');
      assert.equal(unlockPeriod(late, { period, idempotencyKey: key() }).ok, false);
    }
    assert.equal(JSON.stringify(months.map((s) => ret(t, s))), before, way);
    // Q1 in 200, Q2 on 235, Q3 as the setting says; the year is their sum on the form, the table and the file.
    const own = 25000 + (way === 'own_line' ? 25000 : 0);
    assert.deepEqual([base(ret(t, YEAR), '200'), base(ret(t, YEAR), '235'), base(ret(t, YEAR), '299')], [225000 + own, own, 225000], way);
    assert.equal(must(exportVatBookings(t.ctx, YEAR), 'table').sums.find((x) => x.code === '235').baseMinor, own);
    assert.equal(/reductionOfConsideration>([\d.]+)</.exec(must(exportVatReturnEch0217(t.ctx, Q2), 'file').xml)[1], '250.00');
  }
});

// Finding 1, repaired: this export left no record (no checklist run), so the call states the way of the file that went out.
test('a return exported in one way and marked as filed after the setting changed keeps the way of the export', () => {
  const t = world();
  threeQuarters(t);
  const sent = must(exportVatReturnEch0217(t.on('2026-04-02'), Q1), 'file');
  assert.doesNotMatch(sent.xml, /reductionOfConsideration/);
  set(t, 'own_line');
  const answer = must(markVatPeriodFiled(t.on('2026-04-05'), { period: '2026-Q1', reductionsLine: 'in_200', idempotencyKey: key() }), 'file');
  assert.equal(answer.reductionsLine, 'in_200');
  assert.equal(base(ret(t, Q1), '235'), 0, 'the return on file is the one that was sent');
});

// The way a filing keeps when nobody states it (second round): what the checklist recorded, through the registry.
const callOn = (t, day, name, input, actor = 'studio') =>
  getAction(name).run({ store: t.store, clock: fixedClock(`${day}T08:00:00.000Z`), ids: t.ids, actor, embedder: true }, { workspaceId: t.workspaceId, idempotencyKey: key(), ...input });
const ITEMS = ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported'];
const startRun = (t, day, period = '2026-Q1') => must(callOn(t, day, 'checklist_start', { templateId: 'vat_period', period }), 'run').runId;
const tick = (t, day, runId, items = ITEMS) => items.map((itemId) => callOn(t, day, 'checklist_item_complete', { runId, itemId }));
// Where the record and the setting differ the answer names no way (F5) but still says what the record holds: that is asked here.
const wouldKeep = (t) => ((r) => r?.reductionsLine ?? r?.recorded)(must(vatPeriodChecks(t.ctx, Q1), 'checks').reductions);

test('exported, setting changed, exported again: the filing keeps the way of the file sent last, or asks', () => {
  const t = world();
  threeQuarters(t);
  const runId = startRun(t, '2026-04-02');
  for (const r of tick(t, '2026-04-02', runId)) must(r, 'first export');
  set(t, 'own_line');
  assert.match(must(exportVatReturnEch0217(t.on('2026-04-03'), Q1), 'second export').xml, /reductionOfConsideration/);
  tick(t, '2026-04-03', runId, ['ech0217_exported']); // what the page sends behind an export, and it ignores the answer
  const filed = callOn(t, '2026-04-05', 'vat_mark_filed', { period: '2026-Q1' });
  assert.ok(!filed.ok || filed.reductionsLine === 'own_line', `kept ${filed.reductionsLine}, sent own_line`);
});

test('a proposal to file that names no way keeps the way it was drafted under, or is not carried out', () => {
  const t = world();
  threeQuarters(t);
  const drafted = handleRest('vat_mark_filed', { workspaceId: t.workspaceId, period: '2026-Q1', idempotencyKey: 'd' }, { store: t.store, clock: fixedClock('2026-04-05T08:00:00.000Z'), ids: t.ids, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  set(t, 'own_line');
  const done = callOn(t, '2026-04-06', 'approve_drafted_action', { actionId: drafted.actionId });
  assert.ok(!done.ok || done.result.reductionsLine === 'in_200', JSON.stringify(done.result));
});

test('the recorded export: the export row and no other, of this period; changed books fall back to the setting', () => {
  const t = world();
  threeQuarters(t);
  const first = startRun(t, '2026-04-02');
  tick(t, '2026-04-02', first);
  set(t, 'own_line');
  tick(t, '2026-04-03', first, ['vat_return_computed']);
  assert.equal(wouldKeep(t), 'in_200', 'a return computed again is no export');
  for (const r of tick(t, '2026-04-04', first)) must(r, 'the whole list again');
  set(t, 'in_200');
  assert.equal(wouldKeep(t), 'own_line', 'the later export');
  for (const r of tick(t, '2026-07-02', startRun(t, '2026-07-02', '2026-Q2'))) must(r, 'another quarter');
  assert.equal(wouldKeep(t), 'own_line', 'the export of another quarter says nothing');
  credit(t, '2026-03-20', sale(t, '2026-03-10', [[40000, 'UST81']]), 10000);
  for (const way of ['own_line', 'in_200']) {
    set(t, way);
    assert.equal(wouldKeep(t), way, 'no way matches the record any more');
  }
});

test('[INVARIANT] a book from before the column: its filings read in_200, its next one keeps the way it was filed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-c235-'));
  try {
    const location = join(dir, 'book.db');
    const t = world('effektiv', location);
    threeQuarters(t);
    file(t.on('2026-04-02'), '2026-Q1');
    const filed = JSON.stringify(ret(t, Q1));
    t.store.db.close();
    const raw = new Database(location);
    raw.exec('ALTER TABLE period_lock DROP COLUMN vat_reductions_line');
    raw.close();
    const clock = fixedClock('2026-07-02T08:00:00.000Z');
    const store = new SqliteStore({ clock, location });
    const ctx = makeContext(store, { workspaceId: t.workspaceId, actor: 'user_1', clock, ids: t.ids });
    set(t, 'own_line', ctx);
    assert.equal(JSON.stringify(ret(t, Q1, ctx)), filed);
    assert.equal(base(ret(t, Q2, ctx), '235'), 25000);
    file(ctx, '2026-Q2');
    set(t, 'in_200', ctx);
    assert.equal(base(ret(t, Q2, ctx), '235'), 25000);
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[INVARIANT] backup and restore: a restored book shows every filed and open period as the original does', () => {
  const t = world();
  threeQuarters(t);
  const inv = sale(t, '2026-05-06', [[100000, 'UST81']]);
  undo(t, '2026-08-20', pay(t, '2026-05-20', [{ documentId: inv.id, amountMinor: 105938, skontoMinor: 2000 }], 105938));
  set(t, 'own_line');
  file(t.on('2026-04-02'), '2026-Q1');
  set(t, 'in_200');
  file(t.on('2026-07-02'), '2026-Q2');
  set(t, 'own_line');
  const backupDir = mkdtempSync(join(tmpdir(), 'till-c235-'));
  try {
    const deps = { store: t.store, clock: fixedClock('2026-10-02T08:00:00.000Z'), ids: t.ids, actor: 'studio', embedder: true, backupDir };
    const bkp = must(getAction('create_backup').run(deps, { workspaceId: t.workspaceId, idempotencyKey: 'b' }), 'backup');
    const back = must(getAction('restore_backup').run(deps, { source: bkp.artifactRef, newWorkspaceName: 'Zurück AG', confirmed: true, idempotencyKey: 'r' }), 'restore');
    const there = makeContext(t.store, { workspaceId: back.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids });
    for (const way of ['own_line', 'in_200']) {
      set(t, way);
      set(t, way, there);
      for (const s of [Q1, Q2, span('07-01', '09-30'), YEAR]) assert.deepEqual(formOf(ret(t, s, there)), formOf(ret(t, s)), `${way} ${s.periodStart}`);
    }
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }
});

test('[INVARIANT] nothing is written: a return, a table and a change of the setting leave journal, payments and locks as they were', () => {
  const t = world();
  threeQuarters(t);
  file(t.on('2026-04-02'), '2026-Q1');
  const rows = () => JSON.stringify(['journal_entry', 'journal_line', 'payment', 'payment_allocation', 'payment_vat_piece', 'document', 'period_lock'].map((x) => t.store.db.prepare(`SELECT * FROM ${x} ORDER BY rowid`).all()));
  const before = rows();
  for (const way of ['own_line', 'in_200']) {
    set(t, way);
    ret(t, YEAR);
    must(exportVatBookings(t.ctx, YEAR), 'table');
  }
  assert.equal(rows(), before);
});

test('[INVARIANT] two companies in one file: the filing and the setting of one never decide a period of the other', () => {
  const t = world();
  threeQuarters(t);
  const o = secondWorkspace(t);
  const theirs = { ...t, ...o, red: new Set(), on: (day) => makeContext(t.store, { workspaceId: o.workspaceId, actor: 'user_2', clock: fixedClock(`${day}T08:00:00.000Z`), ids: t.ids }) };
  credit(theirs, '2026-02-15', sale(theirs, '2026-02-05', [[40000, 'UST81']]), 10000);
  set(t, 'own_line');
  file(t.on('2026-04-02'), '2026-Q1');
  assert.equal(base(ret(theirs, Q1), '235'), 0, 'our filing on 235 says nothing about theirs');
  set(theirs, 'own_line');
  assert.equal(base(ret(theirs, Q1), '235'), 10000);
  file(theirs.on('2026-04-02'), '2026-Q1');
  set(t, 'in_200');
  set(theirs, 'in_200');
  assert.deepEqual([base(ret(t, Q1), '235'), base(ret(theirs, Q1), '235')], [25000, 10000]);
});

// --- rights -------------------------------------------------------------------------------------------------

test('an agent never turns the setting: its call waits for a person and moves no figure', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const stored = () => deps.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = 'vat.reductions_line'").get(workspaceId).n;
  const answer = handleRest('settings_set', { workspaceId, key: 'vat.reductions_line', value: 'own_line', idempotencyKey: 'a' }, { ...deps, actor: 'agent' }).body;
  assert.ok(answer.ok === false || (answer.drafted === true && answer.reason === 'person_only'), JSON.stringify(answer));
  assert.equal(stored(), 0);
  const direct = settingsSet(makeContext(deps.store, { workspaceId, actor: 'agent', clock: deps.clock, ids: deps.ids }), { key: 'vat.reductions_line', value: 'own_line', idempotencyKey: 'b' });
  assert.equal(direct.error, 'human_only');
});
