/**
 * D253 rebuild (D259): HOW A COPY MASKS IS THE BOOK'S SETTING, a person's override needs a reason, an agent cannot
 * override, and a crashed copy leaves nothing behind for long.
 *
 *   - the plan and the landscape audit name the masking and where each value came from;
 *   - an override that differs from the setting needs `maskingReason`, and the audit records it;
 *   - a governed seat (an agent) is refused any override (`masking_override_needs_person`) and copies with the more
 *     protective of the default and the book's setting (a book loosened to `keep` still drops files for it);
 *   - `ahvNumbers: synthetic` writes valid AHVN13 numbers that are not the real ones; `storedFiles: keep` keeps files;
 *   - a stale scratch directory (dead owner) and an old build file beside a ledger are swept before the next copy.
 * Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { envCopy } from '../../dist/core/landscape/index.js';
import { REAL, landscape, must } from './d253-book.mjs';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

function lastAudit(dir) {
  const lines = readFileSync(join(dir, 'environments.audit.jsonl'), 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

function setSetting(dbPath, key, value) {
  const db = new Database(dbPath);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  try {
    for (const { id } of db.prepare('SELECT id FROM workspace').all()) {
      db.prepare(
        `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json`,
      ).run(id, key, JSON.stringify(value), '2026-11-30T00:00:00.000Z', 'studio');
    }
  } finally {
    db.close();
  }
}

function count(dbPath, sql) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).get().n;
  } finally {
    db.close();
  }
}

/** AHVN13: 756, nine digits, the EAN-13 check digit (written here, so the check is not the code under test). */
function ahvValid(v) {
  const d = String(v).replace(/\D/g, '');
  if (!/^756\d{10}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(d[12]);
}

test('the plan and the audit name the masking; an override needs a reason and is recorded', () => {
  const l = landscape();
  try {
    const plan = must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize' }), 'plan');
    assert.equal(plan.staged, true);
    assert.equal(plan.plan.masking.maskScope, 'all_text');
    assert.equal(plan.plan.masking.storedFiles, 'drop');
    assert.equal(plan.plan.masking.sources.storedFiles, 'setting');

    const noReason = envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', storedFiles: 'keep', confirmed: true });
    assert.equal(noReason.ok, false);
    assert.equal(noReason.error, 'invalid_input');
    assert.equal(noReason.field, 'maskingReason');

    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', storedFiles: 'keep', maskingReason: 'Belege für den Test', confirmed: true }), 'override');
    const rec = lastAudit(l.dir);
    assert.equal(rec.action, 'env_copy');
    assert.deepEqual(rec.detail.masking.overrides.storedFiles, { setting: 'drop', copy: 'keep' });
    assert.equal(rec.detail.masking.reason, 'Belege für den Test');
    assert.ok(count(l.dstPath, 'SELECT COUNT(*) AS n FROM stored_file_blob') > 0, 'storedFiles keep keeps the file contents');

    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', confirmed: true }), 'default copy');
    assert.equal(count(l.dstPath, 'SELECT COUNT(*) AS n FROM stored_file_blob'), 0, 'the default drops every file content');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('a governed seat cannot override and copies with the more protective of the default and the setting', () => {
  const l = landscape();
  try {
    const agent = { ...l.deps, governedSeat: true };
    const refused = envCopy(agent, { source: 'src', target: 'dst', sanitize: 'pseudonymize', storedFiles: 'drop', confirmed: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'masking_override_needs_person');

    // The book's owner loosened files to keep and tightened fakes to row: an agent's copy gets drop and row.
    setSetting(l.srcPath, 'copies.stored_files', 'keep');
    setSetting(l.srcPath, 'copies.pseudonym_key', 'row');
    const plan = must(envCopy(agent, { source: 'src', target: 'dst', sanitize: 'pseudonymize' }), 'agent plan');
    assert.equal(plan.plan.masking.storedFiles, 'drop');
    assert.equal(plan.plan.masking.pseudonymKey, 'row');
    must(envCopy(agent, { source: 'src', target: 'dst', sanitize: 'pseudonymize', confirmed: true }), 'agent copy');
    assert.equal(count(l.dstPath, 'SELECT COUNT(*) AS n FROM stored_file_blob'), 0, 'the agent copy drops the files');

    // A person copying the same book follows its setting.
    const person = must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize' }), 'person plan');
    assert.equal(person.plan.masking.storedFiles, 'keep');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('ahvNumbers synthetic writes valid AHV numbers that are not the real ones; blank writes none', () => {
  const l = landscape();
  try {
    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', ahvNumbers: 'synthetic', maskingReason: 'Lohntest', confirmed: true }), 'synthetic');
    const db = new Database(l.dstPath, { readonly: true });
    const ahvs = db.prepare('SELECT ahv_nr AS v FROM employee WHERE ahv_nr IS NOT NULL').all().map((r) => r.v);
    db.close();
    assert.equal(ahvs.length, 2);
    for (const v of ahvs) {
      assert.ok(ahvValid(v), `${v} is a valid AHVN13`);
      assert.ok(![REAL.ahv, REAL.ahv2].includes(v), 'not a real AHV number');
    }
    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', confirmed: true }), 'blank');
    assert.equal(count(l.dstPath, "SELECT COUNT(*) AS n FROM employee WHERE ahv_nr IS NOT NULL AND ahv_nr != ''"), 0, 'blank writes no AHV number');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('a crashed copy leaves nothing behind for long: stale scratch and build files are swept before the next copy', () => {
  const l = landscape();
  try {
    const deadScratch = join(l.dir, '.copy-crashed');
    mkdirSync(deadScratch, { recursive: true });
    writeFileSync(join(deadScratch, 'source.db'), 'real data of a crashed copy');
    writeFileSync(join(deadScratch, 'owner.pid'), '2147483646');
    const oldBuild = `${l.srcPath}.building`;
    writeFileSync(oldBuild, 'real data before masking');
    const sixHoursAgo = (Date.now() - 7 * 60 * 60 * 1000) / 1000;
    utimesSync(oldBuild, sixHoursAgo, sixHoursAgo);
    const freshBuild = `${l.srcPath}.vacuum`;
    writeFileSync(freshBuild, 'a copy in progress');

    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', confirmed: true }), 'copy');
    assert.equal(existsSync(deadScratch), false, 'the scratch of a dead copy is removed');
    assert.equal(existsSync(oldBuild), false, 'an old build file is removed');
    assert.equal(existsSync(freshBuild), true, 'a fresh build file (a copy in progress) is left alone');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('pseudonymKey row: a key derived from a value of its own row still joins it (code critic r1 minor 3)', () => {
  const l = landscape();
  try {
    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', pseudonymKey: 'row', maskingReason: 'Zeilenweise Testdaten', confirmed: true }), 'row copy');
    const db = new Database(l.dstPath, { readonly: true });
    const rows = db.prepare("SELECT entry_key, entry_ref FROM bank_txn WHERE entry_key LIKE 'nr:%' AND entry_ref IS NOT NULL").all();
    db.close();
    assert.ok(rows.length > 0, 'control: the copy holds nr: keys');
    for (const r of rows) assert.equal(r.entry_key, `nr:${r.entry_ref}`, 'entry_key names its own masked reference');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('name_patterns honours the file and AHV settings, and records row keying (code critic r1 minor 2)', () => {
  const l = landscape();
  try {
    const res = must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', maskScope: 'name_patterns', maskingReason: 'Vergleich', confirmed: true }), 'legacy copy');
    assert.equal(res.summary.maskScope, 'name_patterns');
    assert.equal(lastAudit(l.dir).detail.masking.pseudonymKey, 'row');
    assert.equal(count(l.dstPath, 'SELECT COUNT(*) AS n FROM stored_file_blob'), 0, 'files dropped');
    assert.equal(count(l.dstPath, "SELECT COUNT(*) AS n FROM employee WHERE ahv_nr IS NOT NULL AND ahv_nr != ''"), 0, 'AHV blank');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('name_patterns with other amounts keeps no steps of a price: they hold the real ones in their JSON (D04.2)', async () => {
  const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
  const { makeContext } = await import('../../dist/core/context.js');
  const { systemIdGen } = await import('../../dist/core/ids.js');
  const { fixedClock } = await import('../../dist/core/clock.js');
  const { getAction } = await import('../../dist/api/registry.js');
  const l = landscape();
  const open = (path) => {
    const store = new SqliteStore({ location: path });
    const workspaceId = store.db.prepare('SELECT id FROM workspace ORDER BY rowid LIMIT 1').get().id;
    const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock('2026-06-15T08:00:00.000Z'), ids: systemIdGen });
    let n = 0;
    return { store, run: (verb, input) => must(getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId, ...input, idempotencyKey: `trace-${(n += 1)}` }), verb) };
  };
  const copied = (sanitize, more = {}) => {
    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize, maskScope: 'name_patterns', maskingReason: 'Vergleich', confirmed: true, ...more }), sanitize);
    const { store, run } = open(l.dstPath);
    try {
      const line = store.db.prepare("SELECT id, unit_price_minor AS price, price_trace_id AS trace FROM document_line WHERE unit_price_minor IN (4711, 4711 * 3, 4711 * 7) ORDER BY rowid DESC").get();
      const rows = JSON.stringify(store.db.prepare('SELECT * FROM price_trace').all());
      const order = store.db.prepare('SELECT unit_price_rappen AS price, price_trace_id AS trace FROM so_line ORDER BY rowid DESC').get();
      assert.deepEqual([order.price, order.trace !== null], [line.price, line.trace !== null], 'the order line as the invoice line');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM price_trace_rule').get().n, line.trace !== null ? 1 : 0, 'the rules of the steps go and stay with them');
      return [line.price, line.trace !== null, rows.includes('4711'), run('price_explain', { lineId: line.id }).line.state];
    } finally {
      store.close();
    }
  };
  try {
    const { store, run } = open(l.srcPath);
    const itemId = run('create_item', { name: 'Kabel', unit: 'piece', defaultUnitPriceMinor: 4711, defaultTaxCode: 'UST81' }).item.id;
    run('create_document', { type: 'invoice', lines: [{ itemId, fillFromItem: true, quantityMilli: 1000 }] });
    run('sales_order_create', { contactId: run('create_contact', { name: 'Muster Bau AG', partyRole: 'customer' }).contact.id, lines: [{ itemId, fillFromItem: true, quantityMilli: 1000 }] });
    // D04.4b: which rules a kept price used. Planted: no rule acts yet.
    store.db.prepare("INSERT INTO price_trace_rule (workspace_id, trace_id, rule_id) SELECT workspace_id, id, 'regel' FROM price_trace LIMIT 1").run();
    store.checkpoint();
    store.close();
    assert.deepEqual(copied('pseudonymize'), [4711, true, true, 'priced'], 'the same amounts: the steps go with the line');
    const scaled = copied('structure_synthetic');
    assert.deepEqual(scaled.slice(0, 3), [4711 * 7, false, false]);
    assert.notEqual(scaled[3], 'priced');
    assert.deepEqual(copied('pseudonymize', { scaleFactor: 3 }).slice(0, 3), [4711 * 3, false, false], 'names masked and the amounts multiplied');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('pseudonymKey row: no fake can be checked against a guessed real value (code critic r2 BLOCKER)', async () => {
  const { Pseudonyms, ROW_PSEUDONYM_SALT } = await import('../../dist/core/landscape/pseudonyms.js');
  const l = landscape();
  try {
    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', pseudonymKey: 'row', maskingReason: 'Angriffstest', confirmed: true }), 'row copy');
    const db = new Database(l.dstPath, { readonly: true });
    const rows = db.prepare('SELECT rowid AS rid, first_name AS f FROM employee').all();
    db.close();
    assert.equal(rows.length, 2, 'control: two people');
    // The attacker holds the copy and TILL's code, so every public input: the row id, the recipe, any salt it can name.
    const dictionary = [...REAL.employee, ...REAL.employee2, 'Muster', 'Hans', 'Anna', 'Qwerzo', 'Qwerzina'];
    let recovered = 0;
    for (const salt of ['', ROW_PSEUDONYM_SALT, 'a'.repeat(64)]) {
      const attacker = new Pseudonyms({ mode: 'row', salt, ahvMode: 'blank' });
      for (const r of rows) {
        for (const guess of dictionary) {
          for (const rowKey of [`employee:${r.rid}`, `employee.first_name:${r.rid}`]) {
            if (attacker.name({ rowKey, value: guess }) === r.f) recovered += 1;
          }
        }
      }
    }
    assert.equal(recovered, 0, 'a guessed real name reproduces a fake of the copy');
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

test('the company profile history leaves no real name, address or IBAN in a copy, whichever scope masks it', () => {
  for (const maskScope of ['all_text', 'name_patterns']) {
    const l = landscape();
    try {
      const src = new Database(l.srcPath, { readonly: true });
      const real = src.prepare('SELECT after_description AS v FROM company_profile_change WHERE after_description IS NOT NULL').all().map((r) => r.v).filter((v) => v.length > 5);
      src.close();
      assert.ok(real.includes(REAL.creditorQrIban) && real.includes(REAL.street), 'control: the history of the original holds them');
      must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', maskScope, maskingReason: 'Verlauf', confirmed: true }), maskScope);
      const db = new Database(l.dstPath, { readonly: true });
      const text = JSON.stringify(db.prepare('SELECT * FROM company_profile_change').all());
      db.close();
      for (const v of [REAL.company, REAL.creditorQrIban, REAL.street, REAL.town, REAL.uid]) assert.ok(!text.includes(v), `${maskScope}: ${v}`);
    } finally {
      rmSync(l.dir, { recursive: true, force: true });
    }
  }
});

test('name_patterns redacts the sentences a person typed on a payment (D344)', async () => {
  const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
  const { systemIdGen } = await import('../../dist/core/ids.js');
  const { fixedClock } = await import('../../dist/core/clock.js');
  const { getAction } = await import('../../dist/api/registry.js');
  const l = landscape();
  try {
    const clock = fixedClock('2026-06-15T08:00:00.000Z');
    const store = new SqliteStore({ location: l.srcPath, clock });
    const workspaceId = store.db.prepare('SELECT id FROM workspace ORDER BY rowid LIMIT 1').get().id;
    let n = 0;
    const run = (verb, input) => must(getAction(verb).run({ store, clock, ids: systemIdGen, actor: 'studio' }, { workspaceId, ...input, idempotencyKey: `said-${(n += 1)}` }), verb);
    const contactId = run('create_contact', { name: 'Muster Bau AG', partyRole: 'customer' }).contact.id;
    const documentId = run('create_document', { type: 'invoice', contactId, lines: [{ description: 'Arbeit', unitPriceMinor: 4000, taxCode: 'UST81' }] }).document.id;
    run('issue_invoice', { invoiceId: documentId });
    const { total_minor: amountMinor } = store.db.prepare('SELECT total_minor FROM document WHERE id = ?').get(documentId);
    const bankAccountId = store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(workspaceId).id;
    const { paymentId } = run('record_payment', { direction: 'incoming', date: '2026-06-15', amountMinor, bankAccountId, allocations: [{ documentId, amountMinor }], duplicateReason: 'Zwei Raten von Frau Tannenbach', intent: 'post_payment' });
    const allocationId = store.db.prepare('SELECT id FROM payment_allocation WHERE payment_id = ?').get(paymentId).id;
    run('release_payment_allocation', { allocationId, reason: 'Rechnung von Frau Tannenbach', intent: 'release_allocation' });
    store.checkpoint();
    store.close();
    must(envCopy(l.deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', maskScope: 'name_patterns', maskingReason: 'Vergleich', confirmed: true }), 'copy');
    const copy = new Database(l.dstPath, { readonly: true });
    try {
      assert.match(copy.prepare('SELECT duplicate_reason AS r FROM payment WHERE duplicate_reason IS NOT NULL').get().r, /^\[redigiert /);
      assert.match(copy.prepare('SELECT release_reason AS r FROM payment_allocation WHERE releases_allocation_id IS NOT NULL').get().r, /^\[redigiert /);
    } finally {
      copy.close();
    }
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});
