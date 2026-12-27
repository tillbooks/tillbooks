// @ts-check
// D281 (loh-run-release): the size profiles' control values are a declared list, and every value is one its key's
// schema admits. The registry default stays today's behaviour (einzelperson); Team and up switch the release on.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SIZE_PROFILE_VALUES } from '../../dist/core/access/sizeProfiles.js';
import { settingDef } from '../../dist/core/settings/registry.js';

test('every size-profile value names a registered key and fits its schema', () => {
  for (const [key, byProfile] of Object.entries(SIZE_PROFILE_VALUES)) {
    const def = settingDef(key);
    assert.ok(def, `${key} is a registered setting`);
    if (def === undefined) continue;
    for (const [profile, value] of Object.entries(byProfile)) {
      if (def.schema.type === 'enum') assert.ok(def.schema.values.includes(String(value)), `${key} ${profile}=${String(value)}`);
      else if (def.schema.type === 'boolean') assert.equal(typeof value, 'boolean', `${key} ${profile}`);
      else assert.equal(typeof value, def.schema.type === 'string' ? 'string' : 'number', `${key} ${profile}`);
    }
  }
});

test('payroll.run_release_by_other: off by default, on from Team', () => {
  assert.equal(settingDef('payroll.run_release_by_other')?.default, 'off');
  assert.deepEqual(SIZE_PROFILE_VALUES['payroll.run_release_by_other'], { team: 'on', gruppe: 'on', grossbetrieb: 'on' });
});

// --- Program ledger row 3 (D278.3, 20.12.2026): the 25 `team` keys of G23 US-G23.16 against the profile tables -----
//
// Guarantees, one line each, for the reader:
//  - the spec's `team` table has exactly 25 rows, and every row whose key is built carries the table's value in the
//    applied package (`PROFILE_SETTINGS`) and in this declared list, for team, gruppe and grossbetrieb alike;
//  - the `gruppe` table's overrides of built keys are in `gruppe` (and `grossbetrieb`, which follows it);
//  - this declared list says exactly what the applied packages say (every value that differs from `einzelperson`);
//  - the access table of `accessRank.ts` (`ACCESS_PROFILE_VALUES`) never disagrees with the applied packages.

import { readFileSync } from 'node:fs';
import { PROFILE_SETTINGS } from '../../dist/core/customization/package/profiles.js';
import { ACCESS_PROFILE_VALUES } from '../../dist/core/access/accessRank.js';
import { SOD_RULES_TEMPLATE } from '../../dist/core/access/sodTemplate.js';

const SPEC = readFileSync(new URL('../../docs/specs/specs/G23-configuration-package.md', import.meta.url), 'utf8');

/** The rows of the `| Key | Wert | Warum |` table that follows `heading` in G23 §2b. */
function specTable(heading) {
  const from = SPEC.indexOf(heading);
  assert.ok(from >= 0, `G23 names the table ${heading}`);
  const lines = SPEC.slice(from).split('\n');
  const rows = [];
  let inTable = false;
  for (const line of lines.slice(1)) {
    const t = line.trim();
    if (t.startsWith('|')) {
      inTable = true;
      const cells = t.split('|').slice(1, -1).map((c) => c.trim());
      if (cells[0] === 'Key' || /^-+$/.test(cells[0] ?? '')) continue;
      const key = /^`([^`]+)`/.exec(cells[0] ?? '')?.[1];
      if (key !== undefined) rows.push({ key, raw: cells[1] ?? '', instance: /Instanzteil/.test(cells[0] ?? '') });
    } else if (inTable) break;
  }
  return rows;
}

/** The table's value as the key's schema holds it; undefined for words that name no literal (an unbuilt shape). */
function literal(key, raw) {
  const def = settingDef(key);
  if (key === 'access.sod_rules' && /Vorlage mit 5 Paaren/.test(raw)) return SOD_RULES_TEMPLATE;
  const m = /^`([^`]+)`$/.exec(raw);
  if (m === null || def === undefined) return undefined;
  if (def.schema.type === 'integer' || def.schema.type === 'number') return Number(m[1]);
  if (def.schema.type === 'boolean') return m[1] === 'true' || m[1] === 'on';
  return m[1];
}

const TEAM = specTable('**`team`: a second person works in the book.**');
const GRUPPE = specTable('**`gruppe`: several companies, an IT department.**');

test('row 3: the G23 team table has 25 keys, and every built one carries its value in the packages and this list', () => {
  assert.equal(TEAM.length, 25, `the team table: ${TEAM.map((r) => r.key).join(', ')}`);
  const built = TEAM.filter((r) => settingDef(r.key) !== undefined);
  assert.ok(built.length >= 7, `at least the seven built keys of 20.12.2026: ${built.map((r) => r.key).join(', ')}`);
  for (const { key, raw } of built) {
    const want = literal(key, raw);
    assert.notEqual(want, undefined, `${key}: the table value ${raw} reads as a value of the built key`);
    const overridden = GRUPPE.some((g) => g.key === key);
    for (const p of overridden ? ['team'] : ['team', 'gruppe', 'grossbetrieb']) {
      assert.deepEqual(PROFILE_SETTINGS[key]?.[p], want, `${key} in the ${p} package`);
      if (want !== settingDef(key)?.default) assert.deepEqual(SIZE_PROFILE_VALUES[key]?.[p], want, `${key} ${p} in sizeProfiles.ts`);
    }
  }
});

test('row 3: the gruppe table overrides its built keys in gruppe and grossbetrieb', () => {
  for (const { key, raw, instance } of GRUPPE) {
    if (instance || settingDef(key) === undefined) continue;
    const want = literal(key, raw);
    assert.notEqual(want, undefined, `${key}: ${raw}`);
    for (const p of ['gruppe', 'grossbetrieb']) {
      assert.deepEqual(PROFILE_SETTINGS[key]?.[p], want, `${key} in the ${p} package`);
      assert.deepEqual(SIZE_PROFILE_VALUES[key]?.[p], want, `${key} ${p} in sizeProfiles.ts`);
    }
  }
});

test('row 3: sizeProfiles.ts says exactly what the applied packages say', () => {
  const fromPackages = {};
  for (const [key, values] of Object.entries(PROFILE_SETTINGS)) {
    for (const p of ['team', 'gruppe', 'grossbetrieb']) {
      if (values[p] === values.einzelperson) continue;
      fromPackages[key] = { ...(fromPackages[key] ?? {}), [p]: values[p] };
    }
  }
  assert.deepEqual(SIZE_PROFILE_VALUES, fromPackages);
});

test('row 3: the access table of accessRank.ts agrees with the applied packages', () => {
  for (const [profile, values] of Object.entries(ACCESS_PROFILE_VALUES)) {
    for (const [key, value] of Object.entries(values)) assert.deepEqual(PROFILE_SETTINGS[key]?.[profile], value, `${key} in ${profile}`);
  }
});
