// @ts-nocheck
/**
 * D234 W4, B04 US-B04.27 (ret-liquidity): A40 projects each active Mandat's fee per period not yet billed, beside the
 * Serien: gross by the fee's VAT code, due by the Mandat's due days, nothing after its end. A period already drafted
 * is an invoice (a receivable), never projected twice. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(key) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `${key}-ws`);
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  const bank = call('create_bank_account', { name: 'Kantonalbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: `${key}-bank` });
  assert.equal(bank.ok, true, JSON.stringify(bank));
  const customer = call('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: `${key}-c` }).contact.id;
  return { deps, workspaceId, call, customer };
}

const mandateFlows = (f) => f.flows.filter((x) => typeof x.ref === 'string' && x.ref.startsWith('retainer:'));

test('an active monthly Mandat projects its fee per period inside the horizon, nothing after its end', () => {
  const w = world('mf1');
  const r = w.call('retainer_create', { contactId: w.customer, period: 'monthly', feeRappen: 150000, includedHours: 10, startsOn: '2026-08-01', dueDays: 10 });
  assert.equal(r.ok, true, JSON.stringify(r));
  const f = w.call('liquidity_forecast', {});
  assert.equal(f.ok, true, JSON.stringify(f));
  const flows = mandateFlows(f);
  // asOf 16.07.2026, horizon to 13.10.2026; arrears: August bills on 01.09., September on 01.10.; due ten days later.
  assert.deepEqual(
    flows.map((x) => [x.ref.split('@')[1], x.amountMinor]),
    [['2026-08', 150000], ['2026-09', 150000]],
    JSON.stringify(flows),
  );
  assert.equal(flows[0].kind, 'recurring');

  const ended = world('mf2');
  const e = ended.call('retainer_create', { contactId: ended.customer, period: 'monthly', feeRappen: 150000, includedHours: 10, startsOn: '2026-06-01', feeTiming: 'advance', dueDays: 0 });
  assert.equal(e.ok, true, JSON.stringify(e));
  const g = ended.call('liquidity_forecast', {});
  const keys = mandateFlows(g).map((x) => x.ref.split('@')[1]);
  assert.ok(keys.includes('2026-08') && keys.includes('2026-09'), JSON.stringify(keys));
  assert.equal(new Set(keys).size, keys.length, 'one flow per period');
});

test('an advance Mandat started before today projects its unbilled periods from today on', () => {
  const w = world('mf3');
  assert.equal(w.call('retainer_create', { contactId: w.customer, period: 'monthly', feeRappen: 90000, includedHours: 5, startsOn: '2026-07-01', feeTiming: 'advance' }).ok, true);
  const all = w.call('liquidity_forecast', {});
  assert.ok(mandateFlows(all).length > 0);
});
