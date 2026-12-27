// V12, D172 (U3): `bills.reclass_vat_box` came with the default `name` (the VAT line of a supplier bill that moves to an
// account of the other Ziffer stays, and is named). The owner picked `follow` on 26.12.2026. What a book posts never
// changes by an upgrade: a book that exists when it migrates keeps `name` as a stored row; only a new book follows the
// new default. Invented data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const KEY = 'bills.reclass_vat_box';
const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);
let n = 0;
const key = () => `rvp-${(n += 1)}`;

/** A seat of the company on `store`; the ids go on where they were. */
function seat(deps, store, workspaceId) {
  return (verb, input = {}) => {
    const r = getAction(verb).run({ ...deps, store }, { workspaceId, idempotencyKey: key(), ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
}

/** A company with one bill of 3'243.00 on 1500 under Ziffer 405. */
function company(deps, store, name) {
  const workspaceId = mintWorkspace({ ...deps, store }, name, key()).workspaceId;
  const must = seat(deps, store, workspaceId);
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  const vendorId = must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  const account = (number) => must('list_accounts').accounts.find((a) => a.number === number).id;
  const vendorBillId = must('record_expense', { vendorId, billDate: '2026-05-17', dueDate: '2026-06-09', amountMinor: 324_300, amountIsGross: true, expenseAccountId: account('1500'), description: 'Maschine', taxCode: 'VST-I' }).vendorBillId;
  return { workspaceId, vendorBillId, target: account('4400') };
}

const moved = (deps, store, c) => seat(deps, store, c.workspaceId)('reclassify_vendor_bill', { vendorBillId: c.vendorBillId, expenseAccountId: c.target, reason: 'falsches Konto' }).vatCode;

test('the default moved from name to follow, on record, with one step that keeps name for every company there is', () => {
  assert.ok(change, `SETTING_DEFAULT_CHANGES names ${KEY}`);
  assert.deepEqual([change.from, change.to, settingDef(KEY).default], ['name', 'follow', 'follow']);
  const step = DATA_MIGRATIONS.find((m) => m.generation === change.generation);
  assert.ok(step?.name.startsWith(`u3-default-pin-${KEY}`));
});

test('an existing company goes on leaving and naming the VAT line; one that chose follow keeps it; a new company takes it along', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-reclass-pin-'));
  const location = join(dir, 'till.db');
  try {
    const clock = fixedClock('2026-06-10T09:00:00.000Z');
    const deps = { ...freshDeps(), actor: 'studio', clock };
    const first = new SqliteStore({ location, clock });
    const follows = company(deps, first, 'Schreinerei Auwald GmbH');
    const chose = company(deps, first, 'Velowerk Sihl GmbH');
    first.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, '\"follow\"', '2026-06-10T00:00:00.000Z', 'owner')").run(chose.workspaceId, KEY);
    first.close();

    // The book as a build before the change left it.
    const raw = new Database(location);
    registerAccessGate(raw);
    raw.pragma(`user_version = ${change.generation - 1}`);
    raw.close();

    const store = new SqliteStore({ location, clock });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      const stored = (id) => store.db.prepare('SELECT value_json, updated_by FROM workspace_setting WHERE key = ? AND workspace_id = ?').raw().all(KEY, id);
      assert.deepEqual([stored(follows.workspaceId), stored(chose.workspaceId)], [[['"name"', 'system']], [['"follow"', 'owner']]]);
      const told = store.db.prepare('SELECT workspace_id, new_value_json, seat, capability FROM workspace_setting_change WHERE key = ?').raw().all(KEY);
      assert.deepEqual(told, [[follows.workspaceId, '"name"', 'system', 'migration']]);

      assert.equal(moved(deps, store, follows).followed, false, 'as before the upgrade');
      assert.equal(moved(deps, store, chose).followed, true);
      const fresh = company(deps, store, 'Atelier Lindenhof GmbH');
      assert.deepEqual(stored(fresh.workspaceId), []);
      assert.equal(moved(deps, store, fresh).followed, true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
