// @ts-nocheck
// Support of the L3 code critic's probes (`lohn-l3-critic*.test.mjs`): the hand-off fixture book driven through the REST
// door. SYNTHETIC BY CONSTRUCTION: every person, birth date, AHV number, IBAN and wage is invented.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { recordPromotion } from './promotions-support.mjs';
import { buildHandoffFixture, inventedAhv, must, rest } from './guard-support.mjs';

let n = 0;
export const key = () => `l3c-${(n += 1)}`;

/** An invented person of the probes. */
export const person = (k) => ({ firstName: 'Orsina', lastName: `Probenhalder ${k}`, ahvNr: inventedAhv(`27182818${k % 10}`), employmentPct: 40, startsOn: '2026-01-01' });

export function setup(t, { file = false, live = false } = {}) {
  let dir;
  let path;
  if (file) {
    dir = mkdtempSync(join(tmpdir(), 'till-l3c-'));
    path = join(dir, 'book.sqlite');
  }
  const { fx } = buildHandoffFixture(file ? { location: path } : {});
  // A book in memory is closed too: a file with sixty of them open needed 7 GB.
  t.after(() => {
    fx.store.close?.();
    if (file) rmSync(dir, { recursive: true, force: true });
  });
  if (live) {
    fx.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio')").run(fx.workspaceId);
    recordPromotion(fx.db, fx.workspaceId);
  }
  const raw = (verb, input) => rest(fx, verb, { idempotencyKey: key(), ...input });
  const call = (verb, input) => {
    const { body } = raw(verb, input);
    assert.equal(body?.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const read = (verb, input) => {
    const { body } = rest(fx, verb, input);
    assert.equal(body?.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const at = (day) => fx.clock.set(`${day}T08:00:00.000Z`);
  const pay = (input) => call('payroll_person_pay_set', input);
  return {
    fx, dir, path, raw, call, read, at, pay,
    get: (employeeId, asOf, more = {}) => read('payroll_person_pay_get', { employeeId, asOf, ...more }),
    basis: (employeeId, amountMinor, validFrom, more = {}) => pay({ employeeId, kind: 'basis', basis: 'monthly', amountMinor, validFrom, ...more }),
    setting: (k, value) => call('settings_set', { key: k, value }),
    ctx: () => ({ store: fx.store, workspaceId: fx.workspaceId, clock: fx.clock, ids: fx.ids, actor: 'studio' }),
    older(k, birthDate, sex = 'm') {
      const employeeId = must(fx, 'hr_employee_upsert', { employee: person(k), idempotencyKey: key() }).employeeId;
      must(fx, 'payroll_profile_set', { employeeId, profile: { birthDate, sex, residenceCanton: 'BE', workCanton: 'BE' }, idempotencyKey: key() });
      must(fx, 'payroll_payout_profile_set', { employeeId, iban: 'CH9300762011623852957', idempotencyKey: key() });
      return employeeId;
    },
    payWage(employeeId, runMonth, executionDate) {
      at(executionDate);
      return must(fx, 'payroll_net_pay', { runMonth, bankAccountId: fx.bankAccountId, lines: [{ employeeId, netMinor: 180000 }], executionDate, overrideReason: 'Zahltag im Test', confirm: true, idempotencyKey: key() });
    },
    /** The studio seat keeps every right these verbs need but `hr.sensitive`. */
    withoutSensitive() {
      call('invite_member', { email: 'l.o@muster.example', role: 'viewer' });
      const { roleId } = call('define_role', { name: 'LohnOhneSensibel', capabilities: ['hr.payroll', 'hr.read', 'hr.manage', 'read_master_data', 'read_members', 'post'] });
      const studio = fx.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
      fixtureDb(fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, fx.workspaceId, studio);
    },
    rows(name, workspaceId = fx.workspaceId) {
      if (live) return fx.db.prepare(`SELECT * FROM payroll_${name} ORDER BY rowid`).all();
      const db = new Database(shadowPathOf(path, workspaceId), { readonly: true });
      try {
        return db.prepare(`SELECT * FROM payroll_shadow_${name} ORDER BY rowid`).all();
      } finally {
        db.close();
      }
    },
  };
}
