// @ts-nocheck
// D243 R01 ka-use-liquid-tile (F00 Fehler): "Flüssige Mittel" counts the cash in the Kassen, and under
// dashboard.cash_scope=bank_only the tile sums the Bankkonten only and says so (k16). SYNTHETIC DATA ONLY
// (the IBAN is the published PostFinance sample).

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, 'Kachel Laden GmbH', 'tile-ws');
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  assert.equal(call('create_bank_account', { name: 'Geschäftskonto', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'ba-1' }).ok, true);
  const post = (key, account, amount) =>
    call('post_entry', { date: '2026-03-01', description: 'Einlage', source: 'manual', idempotencyKey: key, lines: [{ account: accId(account), debit: amount }, { account: accId('2800'), credit: amount }] });
  assert.equal(post('bank-in', '1020', 1000000).ok, true);
  assert.equal(post('cash-in', '1000', 35000).ok, true);
  return { deps, workspaceId, accId, call };
}

const cashTile = (res) => res.tiles.find((t) => t.tile === 'cash');

test('the cash tile adds the Kasse to the Bankkonten under the default (liquidity)', () => {
  const t = world();
  const res = t.call('dashboard_overview', { from: '2026-01-01', to: '2026-03-31' });
  assert.equal(res.ok, true, JSON.stringify(res));
  const tile = cashTile(res);
  assert.equal(tile.valueRappen, 1035000, 'bank 10000.00 plus Kasse 350.00');
  assert.equal(tile.detail.scope, 'liquidity');
  const kasse = tile.detail.registers.find((r) => r.ledgerAccountId === t.accId('1000'));
  assert.equal(kasse.closingMinor, 35000);
});

test('dashboard.cash_scope=bank_only sums the Bankkonten only, and the tile says so', () => {
  const t = world();
  assert.equal(t.call('settings_set', { key: 'dashboard.cash_scope', value: 'bank_only', idempotencyKey: 's-1' }).ok, true);
  const tile = cashTile(t.call('dashboard_overview', { from: '2026-01-01', to: '2026-03-31' }));
  assert.equal(tile.valueRappen, 1000000);
  assert.equal(tile.detail.scope, 'bank_only');
  assert.deepEqual(tile.detail.registers, []);
});
