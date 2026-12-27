// @ts-nocheck
/** SA-S5: a typed rate far from the last one of its pair is stored and named, under `fx.rate_check_percent`. Synthetic data. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, secondWorkspace } from '../payments/support.mjs';
import { recordExchangeRate } from '../../dist/core/fx/rates.js';
import { correctExchangeRate } from '../../dist/core/fx/correctRate.js';
import { rateFarFrom } from '../../dist/core/fx/rateMath.js';
import { getSetting, settingsSet } from '../../dist/core/settings/settings.js';

let n = 0;
const key = () => `r${(n += 1)}`;
const type = (ctx, rate, asOf, over = {}) => recordExchangeRate(ctx, { baseCurrency: 'EUR', rate, asOf, idempotencyKey: key(), ...over });

test('9.32 typed after 0.932 is stored and named with the last rate; so is a tenth of it', () => {
  const { ctx } = setup();
  assert.equal(getSetting(ctx, 'fx.rate_check_percent'), 10);
  assert.equal(type(ctx, '0.932', '2026-12-11').warnings, undefined, 'the first rate has nothing beside it');
  const slip = type(ctx, '9.32', '2026-12-14', { idempotencyKey: 'slip' });
  assert.equal(slip.ok, true);
  assert.equal(slip.created, true);
  const word = [{ code: 'rate_far_from_last', baseCurrency: 'EUR', rate: '9.32', lastRate: '0.932', lastAsOf: '2026-12-11', percent: 10 }];
  assert.deepEqual(slip.warnings, word);
  assert.deepEqual(type(ctx, '9.32', '2026-12-14', { idempotencyKey: 'slip' }).warnings, word, 'a replay says the same');
  assert.deepEqual(type(ctx, '9.32', '2026-12-14').warnings, word, 'typed again it is not held against itself');
  const right = correctExchangeRate(ctx, { rateId: slip.rateId, rate: '0.931', idempotencyKey: key() });
  assert.equal(right.ok, true, JSON.stringify(right));
  assert.equal(right.warnings, undefined);
  assert.equal(correctExchangeRate(ctx, { rateId: slip.rateId, rate: '0.0931', idempotencyKey: key() }).warnings[0].lastRate, '0.932', 'the corrected row is not held against itself');
});

test('the edge is exact, an earlier day is held against the nearest rate, another currency and an imported rate say nothing', () => {
  assert.deepEqual(['1.1', '1.10000001', '0.9', '0.89999999', '1.05'].map((r) => rateFarFrom(r, '1', 10)), [false, true, false, true, false]);
  const { ctx } = setup();
  type(ctx, '0.932', '2026-12-11');
  assert.equal(type(ctx, '9.32', '2026-11-30').warnings[0].lastAsOf, '2026-12-11');
  type(ctx, '1.5', '2026-12-20');
  assert.equal(type(ctx, '9.32', '2026-12-19').warnings[0].lastAsOf, '2026-12-11', 'the one before the day counts, also when a later one is nearer');
  assert.equal(type(ctx, '9.32', '2026-12-14', { baseCurrency: 'USD' }).warnings, undefined);
  assert.equal(type(ctx, '9.32', '2026-12-15', { source: 'rate_api' }).warnings, undefined);
});

test('0 checks nothing, another width is the company\'s; no other book is read (§H-TENANT)', () => {
  const t = setup();
  type(t.ctx, '0.932', '2026-12-11');
  const other = secondWorkspace(t).ctx;
  assert.equal(type(other, '9.32', '2026-12-14').warnings, undefined);
  const set = (value) => assert.equal(settingsSet(t.ctx, { key: 'fx.rate_check_percent', value, idempotencyKey: key() }).ok, true);
  set(0);
  assert.equal(type(t.ctx, '9.32', '2026-12-14').warnings, undefined);
  set(2);
  assert.equal(type(t.ctx, '0.96', '2026-12-12').warnings[0].percent, 2);
});

test('one rate for several days is held against the last one before them, once for the whole call', () => {
  const { ctx } = setup();
  type(ctx, '0.932', '2026-12-11');
  const slip = type(ctx, '9.32', '2026-12-14', { asOfTo: '2026-12-16' });
  assert.deepEqual([slip.days.length, slip.warnings], [3, [{ code: 'rate_far_from_last', baseCurrency: 'EUR', rate: '9.32', lastRate: '0.932', lastAsOf: '2026-12-11', percent: 10 }]]);
  assert.equal(type(ctx, '0.94', '2026-12-08', { asOfTo: '2026-12-10' }).warnings, undefined);
});
