// @ts-nocheck
// R01 kasse-2: one slip in parts (two VAT rates, two Gründe), entered once, posted as ONE entry.
// SYNTHETIC DATA ONLY: every name and amount is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(name = 'Beispiel Laden GmbH', key = 'ws') {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  assert.equal(call('vat_seed_defaults', {}).ok, true);
  assert.equal(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  const legs = (entryId) =>
    deps.store.db
      .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS tax FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
      .all(entryId)
      .map((l) => [l.number, l.d, l.c]);
  return { deps, workspaceId, accId, call, count, legs };
}


const fill = (t) => assert.equal(t.call('book_cash_entry', { direction: 'in', amountMinor: 100000, date: '2026-03-02', reasonId: 'bankbezug', party: 'Beispielbank AG', idempotencyKey: 'fill' }).ok, true);
const slip = (over = {}) => ({
  direction: 'out', amountMinor: 15940, date: '2026-03-03', reasonId: 'office_supplies', party: 'Laden Lindengrund', purpose: 'Papier und Kaffee', idempotencyKey: 'slip-1',
  parts: [{ amountMinor: 10810 }, { amountMinor: 5130, vatCode: 'VST-I26', text: 'Kaffee' }],
  ...over,
});
const parts = (t) => t.deps.store.db.prepare('SELECT seq, amount_minor, vat_code, text FROM cash_book_entry_part WHERE workspace_id = ? ORDER BY cash_entry_id, seq').all(t.workspaceId).map((r) => Object.values(r));

test('a slip with two VAT rates is one entry: each part at its own rate, the Kasse once', () => {
  const t = world();
  fill(t);
  const res = t.call('book_cash_entry', slip());
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(t.legs(res.entryId), [['6500', 10000, 0], ['1171', 810, 0], ['6500', 5000, 0], ['1171', 130, 0], ['1000', 0, 15940]]);
  assert.deepEqual([res.entry.reasonCode, res.entry.vatCode, res.entry.parts.map((p) => [p.amountMinor, p.vatCode])], ['office_supplies', null, [[10810, 'VST-I'], [5130, 'VST-I26']]]);
  assert.deepEqual(parts(t), [[1, 10810, 'VST-I', null], [2, 5130, 'VST-I26', 'Kaffee']]);
  assert.equal(t.call('book_cash_entry', slip()).entryId, res.entryId);
  assert.equal(parts(t).length, 2, 'a replay books nothing twice');
  assert.throws(() => t.deps.store.db.prepare('UPDATE cash_book_entry_part SET amount_minor = 1').run(), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM cash_book_entry_part').run(), /append-only/);

  const [row] = t.call('cash_book', { from: '2026-03-03', to: '2026-03-03' }).rows;
  assert.deepEqual([row.outMinor, row.balanceMinor, row.parts.map((p) => [p.amountMinor, p.accountNumber, p.vatCode, p.text])], [15940, 84060, [[10810, '6500', 'VST-I', null], [5130, '6500', 'VST-I26', 'Kaffee']]]);

  assert.equal(t.call('reverse_entry', { entryId: res.entryId, date: '2026-03-03', idempotencyKey: 'rev' }).ok, true);
  assert.equal(t.call('cash_book', { from: '2026-03-03', to: '2026-03-03' }).closingMinor, 100000);
  t.deps.store.close();
});

test('the VAT return holds both rates of an income, and the parts may have Gründe of their own', () => {
  const t = world();
  const sale = t.call('list_cash_reasons').reasons.find((r) => r.direction === 'in' && r.vatCode !== null);
  const reduced = t.deps.store.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind = 'output' AND rate_bp = 260").get(t.workspaceId).code;
  const res = t.call('book_cash_entry', {
    direction: 'in', amountMinor: 10810 + 5130 + 300, date: '2026-03-03', reasonId: sale.code, party: 'Laufkundschaft', idempotencyKey: 'sale',
    parts: [{ amountMinor: 10810 }, { amountMinor: 5130, vatCode: reduced }, { amountMinor: 300, reasonId: 'bankbezug' }],
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const legs = t.legs(res.entryId);
  assert.deepEqual(legs[0], ['1000', 16240, 0]);
  assert.deepEqual(legs.filter((l) => l[0] === '2200').map((l) => l[2]), [810, 130]);
  assert.equal(res.entry.reasonCode, null, 'no one Grund is the entry\'s');
  const [row] = t.call('cash_book', { from: '2026-03-03', to: '2026-03-03', reasonId: sale.code }).rows;
  assert.equal(row.entryId, res.entryId, 'the filter finds a slip by the Grund of a part');
  assert.equal(row.reasonName.includes(sale.name), true);
  t.deps.store.close();
});

test('nothing is booked when the parts miss the total or a part cannot stand', () => {
  const t = world();
  fill(t);
  const before = t.count('journal_entry');
  const refused = (over) => {
    const r = t.call('book_cash_entry', slip({ idempotencyKey: `r-${JSON.stringify(over)}`, ...over }));
    assert.equal(r.ok, false, JSON.stringify(over));
    return r;
  };
  const off = refused({ amountMinor: 15945 });
  assert.deepEqual([off.error, off.partsMinor, off.differenceMinor], ['parts_do_not_add_up', 15940, 5]);
  assert.equal(refused({ parts: [] }).field, 'parts');
  assert.equal(refused({ parts: [{ amountMinor: 16000 }, { amountMinor: -60 }] }).field, 'parts[1].amountMinor');
  assert.equal(refused({ parts: [{ amountMinor: 15940.5 }] }).ok, false);
  assert.equal(refused({ parts: [{ amountMinor: 10810 }, { amountMinor: 5130, vatCode: 'USt81' }] }).ok, false);
  assert.deepEqual([refused({ parts: [{ amountMinor: 10810 }, { amountMinor: 5130, reasonId: 'gibt-es-nicht' }] }).error], ['reason_not_found']);
  assert.equal(refused({ parts: [{ amountMinor: 10810 }, { amountMinor: 5130, counterAccountId: t.accId('1000') }] }).field, 'parts[1].counterAccountId');
  assert.equal(refused({ amountMinor: 200000, parts: [{ amountMinor: 190000 }, { amountMinor: 10000 }], reasonId: 'gibt-es-nicht' }).error, 'reason_not_found');
  assert.equal(t.count('journal_entry'), before);
  assert.equal(t.count('cash_book_entry_part'), 0);
  t.deps.store.close();
});

test('one part books exactly what the plain call books', () => {
  const t = world();
  fill(t);
  const plain = t.call('book_cash_entry', slip({ amountMinor: 10810, parts: undefined, idempotencyKey: 'plain' }));
  const one = t.call('book_cash_entry', slip({ amountMinor: 10810, parts: [{ amountMinor: 10810 }], idempotencyKey: 'one' }));
  assert.deepEqual(t.legs(one.entryId), t.legs(plain.entryId));
  assert.equal(t.count('cash_book_entry_part'), 0);
  t.deps.store.close();
});

test('an old cash book that repeats a split slip is found again', () => {
  const t = world();
  fill(t);
  assert.equal(t.call('book_cash_entry', slip({ text: 'Quittung 12' })).ok, true);
  const csv = (grund) => Buffer.from(`Datum;Text;Ausgabe;Grund;Partei\n03.03.2026;Quittung 12;159.40;${grund};Laden Lindengrund\n`).toString('base64');
  assert.equal(t.call('parse_cash_book_file', { content: csv('office_supplies'), filename: 'alt.csv' }).duplicateCount, 1);
  const rows = Buffer.from('Datum;Text;Ausgabe;Grund;Partei\n03.03.2026;Quittung 12;108.10;office_supplies;Laden Lindengrund\n03.03.2026;Kaffee;51.30;office_supplies;Laden Lindengrund\n03.03.2026;Kaffee;51.30;office_supplies;Laden Lindengrund\n').toString('base64');
  const perRate = t.call('parse_cash_book_file', { content: rows, filename: 'alt.csv' });
  assert.deepEqual([perRate.duplicateCount, perRate.wouldBook.length], [2, 1], 'one row per rate is found too, each part once');
  const file = (...lines) => t.call('parse_cash_book_file', { filename: 'alt.csv', content: Buffer.from(['Datum;Text;Ausgabe;Grund;Partei', ...lines.map(([text, amount]) => `03.03.2026;${text};${amount};office_supplies;Laden Lindengrund`), ''].join('\n')).toString('base64') }).rows.map((r) => r.duplicateOf !== undefined);
  assert.deepEqual(file(['', '108.10']), [false], 'a row without a text is not the slip that has one');
  assert.deepEqual(file(['Quittung 12', '108.10'], ['Quittung 12', '51.30'], ['Quittung 12', '159.40']), [false, false, true], 'a slip answers for its total or its parts');
  assert.deepEqual(file(['Quittung 12', '159.40'], ['Quittung 12', '108.10'], ['Quittung 12', '51.30']), [true, false, false], 'and the other way round');
  assert.equal(t.call('parse_cash_book_file', { content: csv('uebriger_aufwand'), filename: 'alt.csv' }).duplicateCount, 0, 'another Grund is another entry');
  t.deps.store.close();
});

test('the order of the rows never decides what an old cash book books, and nothing that stands is booked again', () => {
  const t = world();
  fill(t);
  const two = (key, a, b) => t.call('book_cash_entry', slip({ text: 'Quittung', amountMinor: a + b, idempotencyKey: key, parts: [{ amountMinor: a }, { amountMinor: b }] }));
  const a = two('a', 10000, 5000);
  assert.equal(two('b', 10000, 3000).ok, true);
  assert.equal(t.call('book_cash_entry', slip({ text: 'Quittung', amountMinor: 15000, idempotencyKey: 'plain', parts: undefined })).ok, true);
  const party = 'Laden Lindengrund';
  const booked = (rows) => {
    const text = ['Datum;Text;Ausgabe;Grund;Partei', ...rows.map(([amount, who = party]) => `03.03.2026;Quittung;${amount};office_supplies;${who}`), ''].join('\n');
    const res = t.call('parse_cash_book_file', { filename: 'alt.csv', content: Buffer.from(text).toString('base64') });
    return res.wouldBook.reduce((sum, r) => sum + r.amountMinor, 0);
  };
  const orders = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));
  for (const [rows, sum] of [
    [[[100], [30], [150]], 0],
    [[[150], [150], [130]], 0],
    [[[150], [100], [50], [130]], 0],
    [[[150], [150], [100]], 0],
    [[[150], [150], [150]], 15000],
    [[[150], [150], [130], [100]], 10000],
    [[[100], [50], [100], [30], [150], [150]], 15000],
    [[[50, 'Anderer Laden']], 5000],
  ]) for (const order of orders(rows)) assert.equal(booked(order), sum, JSON.stringify(order));
  assert.equal(t.call('reverse_entry', { entryId: a.entryId, date: '2026-03-03', idempotencyKey: 'rev' }).ok, true);
  assert.equal(booked([[50]]), 5000, 'a part of a reversed slip stands no more');
  assert.equal(booked([[150], [100], [30]]), 0);
  t.deps.store.close();
});

test('a slip gives its row to an entry that fits no other', () => {
  const t = world();
  fill(t);
  const G = t.call('list_cash_reasons').reasons.filter((r) => r.direction === 'out' && r.kind === 'normal').slice(0, 4).map((r) => r.code);
  assert.equal(G.length, 4);
  let k = 0;
  const post = (over) => { const r = t.call('book_cash_entry', slip({ text: 'Quittung', amountMinor: 6000, parts: undefined, idempotencyKey: `g${(k += 1)}`, ...over })); assert.equal(r.ok, true, JSON.stringify(r)); };
  for (const own of [[0, 1, 2], [1, 3], [0, 1]]) post({ reasonId: G[own[0]], parts: own.map((g) => ({ amountMinor: 6000 / own.length, reasonId: G[g] })) });
  post({ reasonId: G[0] });
  const text = ['Datum;Text;Ausgabe;Grund;Partei', ...G.map((g) => `03.03.2026;Quittung;60;${g};Laden Lindengrund`), ''].join('\n');
  const res = t.call('parse_cash_book_file', { filename: 'alt.csv', content: Buffer.from(text).toString('base64') });
  assert.deepEqual([res.duplicateCount, res.validCount], [4, 0], JSON.stringify(res.rows));
  t.deps.store.close();
});

test('a captured receipt with two rates comes as parts that make up its total; one that does not, says so', () => {
  const t = world();
  assert.equal(t.call('settings_set', { key: 'cash.beleg_to_draft', value: true, idempotencyKey: 's-d' }).ok, true);
  const receipt = (id, breakdown, minor) => {
    const { captureId } = t.call('capture_document', { contentBase64: Buffer.from(`%PDF-1.4 ${id}`).toString('base64'), mime: 'application/pdf', filename: `${id}.pdf`, idempotencyKey: `c-${id}` });
    const fields = Object.entries({ amount: { minor, currency: 'CHF' }, invoice_date: '2026-03-03', vendor_name: 'Laden Lindengrund', vat_breakdown: breakdown }).map(([key, value]) => ({ key, value }));
    const read = t.call('capture_extract', { captureId, source: 'operator', fields, idempotencyKey: `x-${id}` });
    assert.equal(read.ok, true, JSON.stringify(read));
    const fileId = t.deps.store.db.prepare('SELECT document_id AS id FROM captures WHERE id = ?').get(captureId).id;
    return t.call('cash_entry_from_beleg', { fileId });
  };
  const two = receipt('cap-1', '8.1:100.00;2.6:50.00', 15942);
  assert.deepEqual(two.draft.parts, [{ amountMinor: 10812, vatCode: 'VST-I' }, { amountMinor: 5130, vatCode: 'VST-I26' }], 'the Rappen of the rounding go on the largest part');
  fill(t);
  assert.equal(t.call('book_cash_entry', { ...two.draft, purpose: 'Papier', idempotencyKey: 'from-beleg' }).ok, true);
  const off = receipt('cap-2', '8.1:100.00;2.6:50.00', 20000);
  assert.deepEqual([off.draft.parts, off.draft.vatCode, off.missing.includes('parts')], [undefined, undefined, true]);
  t.deps.store.close();
});

test('a euro Kasse: each part converts to francs and the entry balances to the Rappen', () => {
  const t = world();
  t.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 's1' });
  t.call('settings_set', { key: 'cash.foreign_currency', value: 'on', idempotencyKey: 's2' });
  const kasse = t.call('create_cash_register', { name: 'Euro Laden', currency: 'EUR', idempotencyKey: 'eur' }).register;
  assert.equal(t.call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9537', asOf: '2026-03-01', idempotencyKey: 'r' }).ok, true);
  const out = t.call('list_cash_reasons').reasons.find((r) => r.direction === 'in' && r.vatCode !== null);
  const reduced = t.deps.store.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind = 'output' AND rate_bp = 260").get(t.workspaceId).code;
  const res = t.call('book_cash_entry', { registerId: kasse.id, direction: 'in', amountMinor: 3337 + 1111 + 777, date: '2026-03-03', reasonId: out.code, party: 'Laufkundschaft', idempotencyKey: 'eur-1', parts: [{ amountMinor: 3337 }, { amountMinor: 1111, vatCode: reduced }, { amountMinor: 777, vatCode: 'none' }] });
  assert.equal(res.ok, true, JSON.stringify(res));
  const sum = t.deps.store.db.prepare('SELECT SUM(base_debit_minor) AS d, SUM(base_credit_minor) AS c, SUM(debit_minor) AS own FROM journal_line WHERE entry_id = ?').get(res.entryId);
  assert.deepEqual([sum.d, sum.own], [sum.c, 5225]);
  assert.equal(sum.d, Math.round(5225 * 0.9537));
  t.deps.store.close();
});

test('a part takes from the entry what a plain call would: an account keeps the Grund and its VAT, a Grund brings its own', () => {
  const t = world();
  fill(t);
  const legsOf = (over, key) => {
    const r = t.call('book_cash_entry', { direction: 'in', date: '2026-03-03', party: 'Laufkundschaft', idempotencyKey: key, ...over });
    assert.equal(r.ok, true, JSON.stringify(r));
    return t.legs(r.entryId);
  };
  const other = t.accId('3400');
  const sale = { reasonId: 'bareinnahme_verkauf' };
  assert.deepEqual(legsOf({ ...sale, amountMinor: 21620, parts: [{ amountMinor: 10810 }, { amountMinor: 10810, counterAccountId: other }] }, 'k1'), [['1000', 21620, 0], ['3200', 0, 10000], ['2200', 0, 810], ['3400', 0, 10000], ['2200', 0, 810]]);
  assert.deepEqual(legsOf({ ...sale, amountMinor: 10810, parts: [{ amountMinor: 10810, counterAccountId: other }] }, 'k2'), legsOf({ ...sale, amountMinor: 10810, counterAccountId: other }, 'k3'), 'one part books what the plain call books');
  const out = { direction: 'out', reasonId: 'office_supplies', vatCode: 'VST-I', purpose: 'Papier', amountMinor: 21620 };
  assert.deepEqual(legsOf({ ...out, parts: [{ amountMinor: 10810 }, { amountMinor: 10810, reasonId: 'privatbezug' }] }, 'k4'), [['6500', 10000, 0], ['1171', 810, 0], ['2850', 10810, 0], ['1000', 0, 21620]], 'no input tax on a private withdrawal');
  assert.deepEqual(legsOf({ ...out, parts: [{ amountMinor: 10810, vatCode: 'none' }, { amountMinor: 10810, counterAccountId: t.accId('6000') }] }, 'k5'), [['6500', 10810, 0], ['6000', 10000, 0], ['1171', 810, 0], ['1000', 0, 21620]]);
  t.deps.store.close();
});
