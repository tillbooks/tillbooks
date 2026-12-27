/**
 * A07 US-A07.14 (`vat-table`): the bookings behind the return as a table. What must hold: per Ziffer the rows of the FILE sum to
 * the form to the Rappen, on every kind of book the return can compute; a Saldo row never carries a tax the return does
 * not know; another book's bookings never appear. The sums are read back out of the CSV text, never off the answer's own `sums`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { postEntry, reverseEntry, ledgerPorts } from '../../dist/core/ledger/index.js';
import { buildVatLines, configureVat, exportVatBookings, setSaldoDeclarationBasis } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { effektivWorld, saldoWorld, saldoSplitWorld, istWorld, emptyWorld, Q2, H1 } from './ech0217-world.mjs';
import { setup } from './support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const TOTALS = new Set(['289', '299']);

/** The CSV as objects, by a reader of its own (quotes, semicolons, CRLF). */
function parse(csv) {
  const rows = [];
  let row = [''];
  let quoted = false;
  for (let i = 0; i < csv.length; i += 1) {
    const c = csv[i];
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') { row[row.length - 1] += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else row[row.length - 1] += c;
    } else if (c === '"') quoted = true;
    else if (c === ';') row.push('');
    else if (c === '\r') continue;
    else if (c === '\n') { rows.push(row); row = ['']; }
    else row[row.length - 1] += c;
  }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const rappen = (text) => { assert.match(text, /^-?\d+\.\d\d$/); return Number(text.replace('.', '')) || 0; };

function assertFoots(ctx, period, label = '') {
  const ret = computeVatReturn(ctx, period);
  assert.equal(ret.ok, true, `${label} ${JSON.stringify(ret)}`);
  const table = exportVatBookings(ctx, period);
  assert.equal(table.ok, true, `${label} ${JSON.stringify(table)}`);
  const rows = parse(table.csv);
  assert.equal(rows.length, table.rows);
  const seen = new Set();
  for (const l of ret.lines) {
    if (TOTALS.has(l.code)) { assert.ok(!rows.some((r) => r.Ziffer === l.code)); continue; }
    const mine = rows.filter((r) => r.Ziffer === l.code);
    seen.add(l.code);
    assert.equal(mine.reduce((a, r) => a + rappen(r.Umsatz), 0), l.baseMinor, `${label} base of ${l.code}`);
    const noTax = ['200', '220', '221', '230'].includes(l.code) || (ret.method === 'saldo' && /^3[23]/.test(l.code));
    if (noTax) assert.ok(mine.every((r) => r.Steuer === ''), `${label} ${l.code} states no tax per booking`);
    else assert.equal(mine.reduce((a, r) => a + rappen(r.Steuer), 0), l.taxMinor, `${label} tax of ${l.code}`);
    const sum = table.sums.find((s) => s.code === l.code);
    if (mine.length > 0) assert.deepEqual([sum.rows, sum.baseMinor, sum.taxMinor], [mine.length, l.baseMinor, noTax ? null : l.taxMinor]);
  }
  // A Ziffer the form does not carry (its figures cancel) may stand in the table, with a sum of nothing.
  for (const s of table.sums) if (!seen.has(s.code)) assert.deepEqual([s.baseMinor, s.taxMinor || 0], [0, 0], `${label} ${s.code}`);
  return { ret, table, rows };
}

function book(s) {
  const ctx = makeContext(s.store, { workspaceId: s.workspaceId, actor: 'user_1', clock: s.clock, ids: s.ids, ...ledgerPorts({ store: s.store, workspaceId: s.workspaceId, ids: s.ids }) });
  const acc = (n) => ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, n).id;
  let k = 0;
  const post = ({ net, taxCode, date = '2026-05-15', supplyDate = date, other = '3200', direction = 'output', description, undated = false, ...extra }) => {
    const lines = buildVatLines(ctx, {
      counterAccount: acc(direction === 'output' ? '1100' : '2000'),
      revenueOrExpenseAccount: acc(other),
      amountMinor: net,
      amountIsGross: false,
      taxCode,
      direction,
      supplyDate,
    });
    const r = postEntry(ctx, { date, source: 'manual', idempotencyKey: `bt-${(k += 1)}`, lines: undated ? lines.map(({ supplyDate: _day, ...line }) => line) : lines, ...(description ? { description } : {}), ...extra });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  return { ctx, post };
}

test('US-A07.14: the effektiv table foots to every Ziffer, Bezugsteuer in 383 and in 400', () => {
  const { rows, table } = assertFoots(effektivWorld(), Q2);
  assert.equal(table.filename, 'mwst-buchungen-2026-Q2.csv');
  assert.deepEqual([...new Set(rows.map((r) => r.Ziffer))], ['200', '220', '303', '313', '383', '400', '405']);
  assert.equal(rows.filter((r) => r['MWST-Code'] === 'BEZUG').length, 2);
  const out = rows.find((r) => r.Ziffer === '303');
  assert.deepEqual([out.Umsatz, out.Steuer, out['Satz %'], out.Datum, out.Konto, out['Währung'], out.Belege], ['44000.00', '3564.00', '8.10', '2026-05-15', '3200', 'CHF', '0']);
  assert.deepEqual(table.taxPerPeriod, []);
});

test('US-A07.14: Saldo rows carry the turnover including tax and never a tax', () => {
  const { ret, table, rows } = assertFoots(saldoWorld(), H1);
  assert.equal(rows.filter((r) => r.Ziffer === '323').length, 2);
  assert.ok(rows.filter((r) => r.Ziffer === '323').every((r) => r['Satz %'] === '6.20'));
  assert.deepEqual(table.taxPerPeriod, [{ code: '323', taxMinor: ret.payableMinor }]);
});

const RATES = [{ rateBp: 620 }, { rateBp: 370 }];
const ACTIVITIES = [
  { activityId: 'a', name: 'Restauration', rateBp: 620, accounts: ['3200'] },
  { activityId: 'b', name: 'Bankett', rateBp: 620, accounts: ['3400'] },
  { activityId: 'c', name: 'Ablieferung', rateBp: 370, accounts: ['3000'] },
];
function cafe({ year = '2026', basis } = {}) {
  const s = setup({ method: 'saldo', saldoRates: RATES, asOf: `${year === '2026' ? '2026' : '2025'}-01-01` });
  const b = book(s);
  const cfg = configureVat(b.ctx, { method: 'saldo', timing: 'soll', registered: true, asOf: `${year === '2026' ? '2026' : '2025'}-01-01`, saldoRates: RATES, saldoActivities: ACTIVITIES, idempotencyKey: 'c' });
  assert.equal(cfg.ok, true, JSON.stringify(cfg));
  for (const [net, other] of [[1240000, '3200'], [200000, '3400'], [315000, '3000']]) b.post({ net, other, taxCode: 'UST81', date: `${year}-05-15` });
  b.post({ net: 70000, taxCode: 'AUSGENOMMEN', date: `${year}-05-16` });
  b.post({ net: 90000, taxCode: 'BEZUG', other: '4000', direction: 'input', date: `${year}-05-16` });
  if (basis) assert.equal(setSaldoDeclarationBasis(b.ctx, { taxPeriod: year, basis, idempotencyKey: 'e' }).ok, true);
  return b.ctx;
}

test('US-A07.14: several Saldosteuersätze, each row at the rate and on the Ziffer of its Tätigkeit', () => {
  const now = assertFoots(cafe(), H1).rows.filter((r) => /^32|^33/.test(r.Ziffer));
  assert.deepEqual(now.map((r) => [r.Ziffer, r.Konto, r['Satz %']]).sort(), [['323', '3000', '3.70'], ['323', '3200', '6.20'], ['323', '3400', '6.20']]);
  const old = assertFoots(cafe({ year: '2024' }), { periodStart: '2024-01-01', periodEnd: '2024-06-30' }).rows.filter((r) => /^32|^33/.test(r.Ziffer));
  assert.deepEqual(old.map((r) => [r.Ziffer, r.Konto]).sort(), [['323', '3200'], ['323', '3400'], ['333', '3000']]);
  const elected = assertFoots(cafe({ basis: 'highest_rate' }), H1).rows.filter((r) => r.Ziffer === '323');
  assert.ok(elected.length === 3 && elected.every((r) => r['Satz %'] === '6.20'));
});

test('US-A07.14: two rate eras, a foreign two-rate invoice and a reversal foot too', () => {
  const { ctx, post } = book(setup());
  post({ net: 100000, taxCode: 'UST81', date: '2026-04-10', supplyDate: '2023-12-20' });
  post({ net: 100000, taxCode: 'UST81', date: '2026-04-11' });
  const wrong = post({ net: 33333, taxCode: 'UST26', date: '2026-04-12' });
  assert.equal(reverseEntry(ctx, { entryId: wrong.entryId, date: '2026-04-13', idempotencyKey: 'r1' }).ok, true);
  post({ net: 1234, taxCode: 'VST-M', other: '4000', direction: 'input' });
  const { rows } = assertFoots(ctx, Q2);
  assert.deepEqual(rows.filter((r) => r.Ziffer === '302').map((r) => [r.Leistungsdatum, r['Satz %']]), [['2023-12-20', '7.70']]);
  assert.deepEqual(rows.filter((r) => r.Ziffer === '313').map((r) => r.Umsatz), ['333.33', '-333.33']);
});

test('US-A07.14: a reversal of an undated sale of the old rates names the day of the sale, not its own', () => {
  const { ctx, post } = book(setup());
  const sale = post({ net: 100000, taxCode: 'UST81', date: '2023-12-20', undated: true });
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND supply_date IS NOT NULL').get(sale.entryId).n, 0);
  assert.equal(reverseEntry(ctx, { entryId: sale.entryId, date: '2024-02-01', idempotencyKey: 'r1' }).ok, true);
  const { rows } = assertFoots(ctx, { periodStart: '2024-01-01', periodEnd: '2024-03-31' });
  assert.deepEqual(rows.filter((r) => r.Ziffer === '302').map((r) => [r.Datum, r.Leistungsdatum, r['Satz %'], r.Umsatz, r.Steuer]), [['2024-02-01', '2023-12-20', '7.70', '-1000.00', '-77.00']]);
});

test('US-A07.14: 60 random books foot to the Rappen', () => {
  let seed = 23122026;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const kinds = [['UST81', '3200', 'output'], ['UST26', '3200', 'output'], ['UST38', '3200', 'output'], ['EXPORT0', '3200', 'output'], ['AUSLAND0', '3200', 'output'], ['AUSGENOMMEN', '3200', 'output'],
    ['VST-M', '4000', 'input'], ['VST-M26', '4000', 'input'], ['VST-I', '4000', 'input'], ['BEZUG', '4000', 'input']];
  for (let b = 0; b < 60; b += 1) {
    const { ctx, post } = book(setup());
    for (let i = 0; i < 12; i += 1) {
      const [taxCode, other, direction] = kinds[rnd(kinds.length)];
      const month = 4 + rnd(3);
      const eur = rnd(3) === 0 ? { currency: 'EUR', fxRate: `0.9${String(rnd(1000)).padStart(3, '0')}` } : {};
      const r = post({ net: 1 + rnd(999999), taxCode, other, direction, date: `2026-0${month}-${String(1 + rnd(28)).padStart(2, '0')}`, ...eur });
      if (rnd(6) === 0) reverseEntry(ctx, { entryId: r.entryId, date: '2026-06-30', idempotencyKey: `rv-${b}-${i}` });
    }
    assertFoots(ctx, Q2, `book ${b}`);
  }
});

test('US-A07.14: one Ziffer alone, a total refused with its parts, a Ziffer without a figure not found', () => {
  const ctx = effektivWorld();
  const only = exportVatBookings(ctx, { ...Q2, code: '400' });
  assert.equal(only.filename, 'mwst-buchungen-2026-Q2-ziffer-400.csv');
  assert.deepEqual(new Set(parse(only.csv).map((r) => r.Ziffer)), new Set(['400']));
  assert.deepEqual([exportVatBookings(ctx, { ...Q2, code: '479' }).error, exportVatBookings(ctx, { ...Q2, code: '479' }).addsUp], ['derived_total', '400-420']);
  for (const code of ['343', 'constructor', '__proto__', 'toString']) assert.equal(exportVatBookings(ctx, { ...Q2, code }).error, 'not_found', code);
  assert.equal(exportVatBookings(saldoWorld(), { ...H1, code: '479' }).addsUp, '470-471', 'the Saldo form adds up other lines');
  assert.equal(exportVatBookings(ctx, { ...Q2, format: 'xlsx' }).error, 'invalid_input');
  assert.equal(exportVatBookings(ctx, { periodStart: '2026-04-31', periodEnd: '2026-06-30' }).error, 'invalid_input');
});

test('US-A07.14: a refusal of the return is the refusal of the table, an empty period an empty table', () => {
  assert.equal(exportVatBookings(istWorld(), Q2).error, 'unsupported');
  assert.equal(exportVatBookings(saldoSplitWorld(), H1).error, 'saldo_activity_split_required');
  const empty = exportVatBookings(emptyWorld(), Q2);
  assert.deepEqual([empty.ok, empty.rows, empty.csv.split('\r\n').length], [true, 0, 2]);
});

test('US-A07.14: a formula in a text is defused, a quote survives', () => {
  const { ctx, post } = book(setup());
  post({ net: 100, taxCode: 'UST81', description: '=HYPERLINK("http://x.example";"a")' });
  assert.equal(parse(exportVatBookings(ctx, Q2).csv)[0].Text, '\'=HYPERLINK("http://x.example";"a")');
});

test('US-A07.14 §H-TENANT: another book in the same file never appears', () => {
  const a = setup();
  const b = setup({ store: a.store, ids: a.ids });
  const mine = book(a);
  const other = book(b);
  mine.post({ net: 100000, taxCode: 'UST81' });
  other.post({ net: 777700, taxCode: 'UST81' });
  const { rows } = assertFoots(mine.ctx, Q2);
  assert.deepEqual(rows.map((r) => r.Umsatz), ['1000.00', '1000.00']);
});

test('US-A07.14: the return itself does not carry the booked lines', () => {
  assert.equal(computeVatReturn(effektivWorld(), Q2).bookingLines, undefined);
});

test('US-A07.14: a row names the customer and counts the receipts on its booking', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster Tabelle AG', 'bt-ws');
  let n = 0;
  const must = (name, input) => {
    const r = getAction(name).run(deps, { workspaceId, idempotencyKey: `bt-reg-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults', {});
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const contactId = must('create_contact', { kind: 'company', name: 'Muster Kundin AG', partyRole: 'customer', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' } }).contact.id;
  const draft = must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] });
  const doc = must('issue_invoice', { invoiceId: draft.document.id }).document;
  const day = doc.issueDate;
  const read = () => parse(must('vat_bookings_export', { periodStart: `${day.slice(0, 5)}07-01`, periodEnd: `${day.slice(0, 5)}09-30` }).csv).filter((r) => r.Ziffer === '303');
  const before = read();
  assert.deepEqual(before.map((r) => r.Gegenpartei), ['Muster Kundin AG']);
  const entryId = before[0].Buchung;
  const fileId = must('files_upload', { title: 'Beleg', filename: 'beleg.pdf', mime: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4 beleg').toString('base64') }).file.id;
  must('files_link', { fileId, entityKind: 'journal_entry', entityId: entryId });
  assert.equal(Number(read()[0].Belege), Number(before[0].Belege) + 1);
});
