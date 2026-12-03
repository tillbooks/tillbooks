// @ts-nocheck
// D243 R03 ka-use-rate-column (Fix, A43, decision k17): a till export with a VAT-RATE column but no VAT column is
// read `from_template`; the rate cell must not be ignored. A row whose stated rate disagrees with the booking
// template's code for its kind is HELD (`settlement.table_rate_check` = refuse, the default) or warned (warn).
// SYNTHETIC BY CONSTRUCTION: the till ("Kurswerk"), every row, id and amount is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { settlementFromTable } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, must, SYSTEM, PROCESSOR } from '../settlement/support.mjs';

const src = { system: SYSTEM, processor: PROCESSOR };

// An 8.1 % row and a 2.6 % row of one invented bakery day, no VAT column.
const CSV = ['Datum,ID,Betrag,MWST-Satz', '01.09.2026,Z-0001,108.10,8.1', '01.09.2026,Z-0002,102.60,2.6', '02.09.2026,Z-0003,54.05,8.1 %'].join('\n');

test('the guess reads a rate column without a VAT column from the template (the defect premise)', () => {
  const t = settlementWorld();
  setTemplate(t);
  const r = must(settlementFromTable(t.ctx, { ...src, content: CSV }));
  assert.equal(r.mapping.vat.mode, 'from_template');
  assert.equal(r.mapping.columns.vatRate, 'MWST-Satz');
});

test('refuse (default): the 2.6 % row is held with a reason naming the row, the stated rate and the template code; the 8.1 % rows pass', () => {
  const t = settlementWorld();
  setTemplate(t);
  const r = must(settlementFromTable(t.ctx, { ...src, content: CSV }));
  const ids = r.settlement.events.filter((e) => e.kind === 'sale').map((e) => e.id);
  assert.equal(ids.some((id) => id.includes('Z-0002')), false, 'the 2.6 % row never books at 8.1 %');
  assert.equal(ids.length, 2);
  for (const e of r.settlement.events) assert.equal(e.vat.code, 'UST81');
  const held = r.refusedRows.find((x) => x.code === 'rate_mismatch');
  assert.ok(held, JSON.stringify(r.refusedRows));
  assert.equal(held.row, 3);
  assert.match(held.reason, /row 3/);
  assert.match(held.reason, /2\.6 %/);
  assert.match(held.reason, /UST81/);
  assert.match(held.reason, /8\.1 %/);
});

test('warn: the row books at the template code and the warning names the row, the rate and the code', () => {
  const t = settlementWorld();
  setTemplate(t);
  const set = settingsSet(t.ctx, { key: 'settlement.table_rate_check', value: 'warn', reason: 'test: warn only', idempotencyKey: 'rate-warn' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const r = must(settlementFromTable(t.ctx, { ...src, content: CSV }));
  assert.equal(r.refusedRows.length, 0);
  assert.equal(r.settlement.events.filter((e) => e.kind === 'sale').length, 3);
  assert.ok(r.settlement.warnings.some((w) => /row 3/.test(w) && /2\.6 %/.test(w) && /UST81/.test(w)), JSON.stringify(r.settlement.warnings));
});

test('an unreadable rate cell is held under refuse, never guessed', () => {
  const t = settlementWorld();
  setTemplate(t);
  const csv = ['Datum,ID,Betrag,MWST-Satz', '01.09.2026,Z-0001,108.10,acht'].join('\n');
  const r = must(settlementFromTable(t.ctx, { ...src, content: csv }));
  assert.equal(r.refusedRows[0]?.code, 'rate_unreadable');
  assert.equal(r.settlement.events.length, 0);
});

test('a matching rate column changes nothing', () => {
  const t = settlementWorld();
  setTemplate(t);
  const csv = ['Datum,ID,Betrag,MWST-Satz', '01.09.2026,Z-0001,108.10,8.10%', '01.09.2026,Z-0002,54.05,"8,1"'].join('\n');
  const r = must(settlementFromTable(t.ctx, { ...src, content: csv }));
  assert.deepEqual(r.refusedRows, []);
  assert.deepEqual(r.settlement.events.map((e) => [e.amount, e.net, e.vat.amount]), [
    ['108.10', '100.00', '8.10'],
    ['54.05', '50.00', '4.05'],
  ]);
});
