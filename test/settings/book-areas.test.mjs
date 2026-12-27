// D257 item 1 (owner, 30.11.2026): THE MENU OF A BOOK FOLLOWS ITS BETRIEBSART. One workspace setting per optional
// area (`areas.<id>`), portable, read and set through the existing settings verbs; six Betriebsarten as G23
// standard packages with exactly the area sets of D257; a person applies one on "Anlegen", an agent never applies a
// whole package; generation 31 keeps the menu of a book where a person showed every area.
//
// SYNTHETIC BY CONSTRUCTION: every workspace and value here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SETTINGS, SETTING_PRESENTATION } from '../../dist/core/settings/index.js';
import { BOOK_AREAS, BETRIEBSART_DEFS, DEFAULT_BOOK_AREAS, bookAreaKey, bookAreaOfKey } from '../../dist/core/settings/bookAreas.js';
import { BETRIEBSART_PACKAGES, STANDARD_PACKAGES } from '../../dist/core/customization/package/standards.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

const as = (fx, actor, name, input, workspaceId = fx.workspaceId) => getAction(name).run({ ...fx.deps, actor }, { workspaceId, ...input });
const person = (fx, name, input, ws) => as(fx, 'studio', name, input, ws);

/** The areas a workspace shows, read back through `settings_get` (the verb an agent reads them by). */
function areasOn(fx, ws) {
  return BOOK_AREAS.filter((a) => {
    const r = person(fx, 'settings_get', { key: bookAreaKey(a) }, ws);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.setting.value === true;
  });
}

/** Apply a Betriebsart the way "Anlegen" does: the standard package from config_standards, previewed, applied. */
function applyBetriebsart(fx, ws, packageId, key) {
  const pkg = person(fx, 'config_standards', {}, ws).standards.find((s) => s.meta.id === packageId);
  assert.ok(pkg, `no standard package ${packageId}`);
  const diff = person(fx, 'config_diff', { package: pkg }, ws);
  assert.deepEqual(diff.refusals, []);
  const applied = person(fx, 'config_apply', { package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: key }, ws);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  return applied;
}

// --- the fourteen settings ----------------------------------------------------------------------------------

test('fourteen area settings, boolean, portable, a person or an agent may set them, shown in the Bereiche area', () => {
  const rows = SETTINGS.filter((s) => s.key.startsWith('areas.'));
  assert.deepEqual(
    rows.map((s) => s.key),
    ['areas.kasse', 'areas.offerten', 'areas.pipeline', 'areas.auftraege', 'areas.mahnwesen', 'areas.serien', 'areas.kreditoren', 'areas.bestellungen', 'areas.lager', 'areas.anlagen', 'areas.projekte', 'areas.personal', 'areas.fx', 'areas.korrespondenz'],
  );
  for (const s of rows) {
    assert.deepEqual(s.schema, { type: 'boolean' }, s.key);
    assert.equal(s.portable, undefined, `${s.key} travels in a package`);
    assert.equal(s.humanOnly, undefined, `${s.key}: an agent may set it`);
    assert.equal(s.moneyPath, undefined, s.key);
    assert.equal(s.owningCapability, 'manage_settings', s.key);
    assert.equal(s.dialCapability, 'customize', s.key);
    assert.equal(SETTING_PRESENTATION[s.key].area, 'bereiche', s.key);
    assert.equal(bookAreaOfKey(s.key), s.key.slice('areas.'.length));
  }
  assert.equal(bookAreaOfKey('areas.unknown'), null);
  assert.equal(bookAreaOfKey('nav.menu_scope'), null);
});

test('the defaults are the D210 compact menu, which is the migration for a book that never set them', () => {
  const defaults = Object.fromEntries(SETTINGS.filter((s) => s.key.startsWith('areas.')).map((s) => [s.key.slice(6), s.default]));
  assert.deepEqual(defaults, {
    kasse: true,
    offerten: true,
    pipeline: false,
    auftraege: false,
    mahnwesen: true,
    serien: true,
    kreditoren: true,
    bestellungen: false,
    lager: false,
    anlagen: false,
    projekte: false,
    personal: false,
    fx: false,
    korrespondenz: true,
  });
  assert.deepEqual([...DEFAULT_BOOK_AREAS], ['kasse', 'offerten', 'mahnwesen', 'serien', 'kreditoren', 'korrespondenz']);
  const fx = fixture();
  const fresh = mintWorkspace(fx.deps, 'Ohne Betriebsart GmbH', 'ws-none').workspaceId;
  assert.deepEqual(areasOn(fx, fresh), ['kasse', 'offerten', 'mahnwesen', 'serien', 'kreditoren', 'korrespondenz']);
});

test('every value round-trips through settings_set and settings_get; a non-boolean is refused', () => {
  const fx = fixture();
  for (const [i, a] of BOOK_AREAS.entries()) {
    const key = bookAreaKey(a);
    const before = person(fx, 'settings_get', { key }).setting.value;
    for (const value of [!before, before]) {
      const set = person(fx, 'settings_set', { key, value, idempotencyKey: `rt-${i}-${String(value)}` });
      assert.equal(set.ok, true, JSON.stringify(set));
      assert.equal(person(fx, 'settings_get', { key }).setting.value, value, `${key} = ${value}`);
    }
  }
  const bad = person(fx, 'settings_set', { key: 'areas.lager', value: 'on', idempotencyKey: 'bad-1' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_setting_value');
});

test('the agent reads the areas, and its settings_set goes through the existing settings verb', () => {
  const fx = fixture();
  const read = as(fx, 'agent', 'settings_get', { key: 'areas.lager' });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.setting.value, false);
  const listed = as(fx, 'agent', 'settings_list', {});
  assert.equal(listed.settings.filter((s) => s.key.startsWith('areas.')).length, 14);
  const set = as(fx, 'agent', 'settings_set', { key: 'areas.lager', value: true, idempotencyKey: 'ag-1' });
  // Either applied under the agent's customize dial, or a Vorschlag a person releases: never refused as human-only.
  assert.notEqual(set.error, 'human_only', JSON.stringify(set));
});

// --- the six Betriebsarten ---------------------------------------------------------------------------------

test('the six Betriebsarten carry exactly the area sets of D257 item 1', () => {
  const sets = Object.fromEntries(BETRIEBSART_DEFS.map((b) => [b.id, [...b.areas]]));
  assert.deepEqual(sets, {
    dienstleistung: ['offerten', 'mahnwesen', 'serien', 'kreditoren', 'projekte', 'korrespondenz'],
    handel: ['kasse', 'offerten', 'auftraege', 'mahnwesen', 'kreditoren', 'bestellungen', 'lager', 'fx'],
    gastronomie: ['kasse', 'kreditoren', 'bestellungen', 'lager', 'anlagen', 'personal'],
    handwerk_bau: ['offerten', 'auftraege', 'mahnwesen', 'kreditoren', 'bestellungen', 'lager', 'anlagen', 'projekte', 'personal'],
    verein: ['kasse', 'mahnwesen', 'serien', 'kreditoren', 'korrespondenz'],
    alle: [...BOOK_AREAS],
  });
  assert.deepEqual(
    BETRIEBSART_DEFS.map((b) => b.label['de-CH']),
    ['Dienstleistung', 'Handel', 'Gastronomie', 'Handwerk und Bau', 'Verein', 'Alle Bereiche'],
  );
});

test('each Betriebsart is a standard package that names all fourteen areas, on or off, and nothing else', () => {
  assert.equal(BETRIEBSART_PACKAGES.length, 6);
  for (const [i, pkg] of BETRIEBSART_PACKAGES.entries()) {
    const def = BETRIEBSART_DEFS[i];
    assert.equal(pkg.meta.id, def.packageId);
    assert.ok(STANDARD_PACKAGES.includes(pkg), `${pkg.meta.id} is offered by config_standards`);
    assert.deepEqual(Object.keys(pkg.layers.settings), BOOK_AREAS.map(bookAreaKey));
    for (const a of BOOK_AREAS) assert.equal(pkg.layers.settings[bookAreaKey(a)], def.areas.includes(a), `${def.id}: ${a}`);
    assert.deepEqual(pkg.layers.forms, {});
    assert.deepEqual(pkg.layers.fields, {});
  }
});

test('applying each package gives the book exactly its areas, and a second one replaces the first', () => {
  const fx = fixture();
  for (const [i, def] of BETRIEBSART_DEFS.entries()) {
    const ws = mintWorkspace(fx.deps, `Betrieb ${def.id}`, `ws-b${i}`).workspaceId;
    applyBetriebsart(fx, ws, def.packageId, `apply-${def.id}`);
    assert.deepEqual(areasOn(fx, ws), BOOK_AREAS.filter((a) => def.areas.includes(a)), def.id);
  }
  // Handel over Dienstleistung: Projekte goes, Lager comes; nothing of the first set lingers.
  const ws = mintWorkspace(fx.deps, 'Umsteiger GmbH', 'ws-switch').workspaceId;
  applyBetriebsart(fx, ws, 'betriebsart_dienstleistung', 'sw-1');
  applyBetriebsart(fx, ws, 'betriebsart_handel', 'sw-2');
  assert.deepEqual(areasOn(fx, ws), ['kasse', 'offerten', 'auftraege', 'mahnwesen', 'kreditoren', 'bestellungen', 'lager', 'fx']);
});

test('config_apply stays person only: the agent is refused and gets the per-item settings_set calls instead', () => {
  const fx = fixture();
  const ws = mintWorkspace(fx.deps, 'Agent baut auf', 'ws-agent').workspaceId;
  const pkg = person(fx, 'config_standards', {}, ws).standards.find((s) => s.meta.id === 'betriebsart_gastronomie');
  const diff = as(fx, 'agent', 'config_diff', { package: pkg }, ws);
  assert.equal(diff.ok, true, JSON.stringify(diff));
  const refused = as(fx, 'agent', 'config_apply', { package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: 'ag-apply' }, ws);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'human_only');
  assert.equal(diff.calls.every((c) => c.tool === 'settings_set'), true);
  // The calls name every area whose value differs from the default, plus the pins of the rest.
  assert.deepEqual(diff.calls.map((c) => c.args.key).sort(), BOOK_AREAS.map(bookAreaKey).sort());
});

// --- generation 31 ------------------------------------------------------------------------------------------

const AT = '2026-11-30T00:00:00.000Z';

/** A generation-30 book: one workspace where a person showed every area, one compact, one with a stored area. */
function makeGen30File() {
  const dir = mkdtempSync(join(tmpdir(), 'till-areas-g31-'));
  const file = join(dir, 'till.db');
  new SqliteStore({ location: file }).close();
  const db = new Database(file);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  const ws = db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)');
  ws.run('ws_all', 'Alles Sichtbar AG', 'CHF', '01-01', AT);
  ws.run('ws_compact', 'Kompakt GmbH', 'CHF', '01-01', AT);
  const pref = db.prepare('INSERT INTO person_workspace_pref (workspace_id, actor, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)');
  pref.run('ws_all', 'owner', 'nav.menu_scope', '"all"', AT);
  pref.run('ws_compact', 'owner', 'nav.menu_scope', '"compact"', AT);
  // A person in ws_all had already switched Kasse off: that row is kept.
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_all', 'areas.kasse', 'false', ?, 'owner')").run(AT);
  db.pragma('user_version = 30');
  db.close();
  return { dir, file };
}

const storedAreas = (db, ws) =>
  Object.fromEntries(db.prepare("SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? AND key LIKE 'areas.%' ORDER BY key").all(ws).map((r) => [r.key, JSON.parse(r.value_json)]));

test('gen 31: the step exists and the shipped generation reaches it', () => {
  const step = DATA_MIGRATIONS.find((m) => m.generation === 31);
  assert.ok(step, 'no generation 31 data migration');
  assert.ok(step.name.startsWith('d257-book-areas'));
  assert.ok(SCHEMA_GENERATION >= 31);
});

test('gen 31: a book where a person showed every area keeps it; a compact book stores nothing; a replay changes nothing', () => {
  const { dir, file } = makeGen30File();
  try {
    const store = new SqliteStore({ location: file });
    try {
      const all = storedAreas(store.db, 'ws_all');
      assert.equal(all['areas.kasse'], false, 'a stored choice is never overwritten');
      for (const a of BOOK_AREAS.filter((x) => x !== 'kasse')) assert.equal(all[bookAreaKey(a)], true, a);
      assert.equal(
        store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = 'ws_all' AND capability = 'migration' AND key LIKE 'areas.%'").get().n,
        13,
      );
      assert.deepEqual(storedAreas(store.db, 'ws_compact'), {}, 'a compact book follows the defaults, its compact menu');
    } finally {
      store.close();
    }
    const db = new Database(file);
    const before = JSON.stringify(db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all());
    const changes = db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n;
    DATA_MIGRATIONS.find((m) => m.generation === 31).apply(db);
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all()), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n, changes);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
