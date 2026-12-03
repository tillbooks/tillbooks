// @ts-nocheck
// D243 R03 ka-card-gross (`settlement.net_turnover_check`, warn): card and TWINT turnover is booked gross, the fee
// as an expense (MWSTV Art. 46). A table whose day's sales equal its payout with no fee stated is warned.
// SYNTHETIC BY CONSTRUCTION: every row, id and amount is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { settlementFromTable, netTurnoverWarnings } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, must, SYSTEM, PROCESSOR } from '../settlement/support.mjs';

const src = { system: SYSTEM, processor: PROCESSOR };
const NET = ['Datum,ID,Typ,Betrag', '03.09.2026,K-1,Verkauf,97.30', '03.09.2026,K-2,Auszahlung,-97.30'].join('\n');
const GROSS = ['Datum,ID,Typ,Betrag,Gebühr', '03.09.2026,K-1,Verkauf,100.00,2.70', '03.09.2026,K-2,Auszahlung,-97.30,'].join('\n');
const mapping = (fee) => ({
  columns: { day: 'Datum', id: 'ID', kind: 'Typ', amount: 'Betrag', ...(fee ? { fee: 'Gebühr' } : {}) },
  kindMap: { verkauf: 'sale', auszahlung: 'bank_payout' },
  vat: { mode: 'from_template', fees: 'none' },
  dateFormat: 'dd.mm.yyyy',
});

test('a day whose sales equal the payout with no fee is warned as net turnover', () => {
  const t = settlementWorld();
  setTemplate(t);
  const r = must(settlementFromTable(t.ctx, { ...src, content: NET, mapping: mapping(false) }));
  assert.ok(r.settlement.warnings.some((w) => /2026-09-03/.test(w) && /MWSTV Art\. 46/.test(w)), JSON.stringify(r.settlement.warnings));
});

test('a gross day with its fee is not warned, and off drops the warning', () => {
  const t = settlementWorld();
  setTemplate(t);
  const gross = must(settlementFromTable(t.ctx, { ...src, content: GROSS, mapping: mapping(true) }));
  assert.equal(gross.settlement.warnings.some((w) => /MWSTV Art\. 46/.test(w)), false);
  assert.equal(settingsSet(t.ctx, { key: 'settlement.net_turnover_check', value: 'off', reason: 'test', idempotencyKey: 'ntc-off' }).ok, true);
  const net = must(settlementFromTable(t.ctx, { ...src, content: NET, mapping: mapping(false) }));
  assert.equal(net.settlement.warnings.some((w) => /MWSTV Art\. 46/.test(w)), false);
  assert.deepEqual(netTurnoverWarnings(t.ctx, net.settlement.events), []);
});
