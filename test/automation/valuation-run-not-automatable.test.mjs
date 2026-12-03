// Lager Fix row 32, lg-val-automatable (decision e17, 24.11.2026): a rule never posts or reverses a
// valuation run. J06 `inventory_valuation_post` books the OR 960c stock change into the ledger at a
// Bilanzstichtag and `inventory_valuation_reverse` walks it back; both were missing from G01's
// denylist (only D01's report-only `stock_run_valuation` was there), so a stored rule could post a run
// at 03:00 with nobody confirming it. Both are now leg (b): a statutory act a human owns.

import test from 'node:test';
import assert from 'node:assert/strict';

import { NOT_AUTOMATABLE, NOT_AUTOMATABLE_LEGS } from '../../dist/core/automation/denylist.js';

test('lg-val-automatable: posting and reversing a valuation run are not automatable, leg (b)', () => {
  for (const verb of ['inventory_valuation_post', 'inventory_valuation_reverse']) {
    assert.ok(NOT_AUTOMATABLE.has(verb), `${verb} is on the G01 denylist`);
    assert.ok(NOT_AUTOMATABLE_LEGS[verb]?.includes('b'), `${verb} carries leg (b)`);
  }
});
