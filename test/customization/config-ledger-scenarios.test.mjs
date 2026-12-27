// G24 K1 (US-G24.39 U-1, US-G24.3): THE LEDGER AGAINST EVERY CONFORMANCE SCENARIO.
//
// Every write verb's conformance scenario runs once (its setup and its call) on a fresh book, and afterwards the
// configuration ledger must agree with the per-area records that exist independently of it: one `config_change`
// settings row per `workspace_setting_change` row (each naming it), one forms row per `form_layout_change` row, and
// no row written by the system seat (a seed or an upgrade pin is no configuration act). So no settings or form path
// anywhere in the engine bypasses the chokepoint, whichever verb reached it, and a book whose scenarios configure
// nothing holds no ledger row. A scenario whose first call is refused is skipped here: the conformance suite already
// fails on it.
//
// SYNTHETIC BY CONSTRUCTION: the scenarios' own invented worlds.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { SCENARIOS, fixture, seatFor } from '../api/conformance-contract.mjs';
import { LEDGERED_VERBS } from './config-ledger-verbs.mjs';

test('every scenario leaves the ledger in step with the settings and form history, and no system row', () => {
  const drift = [];
  let ledgered = 0;
  let quiet = 0;
  for (const a of ACTIONS.filter((x) => x.kind === 'write')) {
    const scenario = SCENARIOS[a.name];
    if (scenario === undefined) continue;
    const fx = fixture();
    const db = fx.deps.store.db;
    try {
      const input = scenario(fx);
      const prior = db.prepare('SELECT COUNT(*) AS n FROM config_change').get().n;
      const first = a.run(seatFor(fx, a.name), input);
      if (first.ok !== true) continue;
      const one = (sql) => db.prepare(sql).all();
      const wsc = one('SELECT id FROM workspace_setting_change ORDER BY id').map((r) => r.id);
      // S2: `company.<field>` (the company's own facts) is no registry setting and has no settings history row.
      const settingRows = one("SELECT area_row_id AS id FROM config_change WHERE area = 'settings' AND object NOT LIKE 'company.%' ORDER BY area_row_id").map((r) => r.id);
      if (JSON.stringify(wsc) !== JSON.stringify(settingRows)) drift.push(`${a.name}: settings history ${wsc.length} rows, ledger ${settingRows.length}`);
      const flc = one('SELECT id FROM form_layout_change ORDER BY id').map((r) => r.id);
      const formRows = one("SELECT area_row_id AS id FROM config_change WHERE area = 'forms' ORDER BY area_row_id").map((r) => r.id);
      if (JSON.stringify(flc) !== JSON.stringify(formRows)) drift.push(`${a.name}: form history ${flc.length} rows, ledger ${formRows.length}`);
      const system = one("SELECT object FROM config_change WHERE seat = 'system'");
      if (system.length > 0) drift.push(`${a.name}: system rows ${system.map((r) => r.object).join(', ')}`);
      const n = one('SELECT COUNT(*) AS n FROM config_change')[0].n;
      if (n > 0) {
        ledgered += 1;
        // K1C-6: every verb whose own call writes the ledger is in the refusal census (config-ledger-refusals.test.mjs).
        if (n > prior && !LEDGERED_VERBS.includes(a.name)) drift.push(`${a.name}: writes the ledger but is not in LEDGERED_VERBS`);
      } else quiet += 1;
    } finally {
      fx.deps.store.close();
    }
  }
  assert.deepEqual(drift, []);
  // Not vacuous: the configuration scenarios write rows, and most scenarios configure nothing.
  assert.ok(ledgered >= 20, `scenarios that configure something: ${ledgered}`);
  assert.ok(quiet >= 300, `scenarios that configure nothing: ${quiet}`);
});
