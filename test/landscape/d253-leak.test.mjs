/**
 * D253 rebuild: A MASKED COPY CARRIES NO REAL VALUE, in any cell and in any byte of its file.
 *
 * The synthetic book (`d253-book.mjs`) is seeded with every leak class the rebuild names: names, addresses, e-mails,
 * IBANs, a UID and AHV numbers in their columns AND in free text, JSON and idempotency keys; a camt.053 statement
 * whose payer names and amounts the engine folds into `bank_statement.content_hash` (a plain join, not a hash) and
 * `bank_txn.entry_key`; bank rules keyed `iban:<IBAN>` and `name:<name>`; stored files with distinctive bytes; an
 * issued invoice and a reminder (whose `workspace.creditor_address` JSON `dunning_fee_reverse` parses).
 *
 * A real `env_copy` (snapshot, restore, mask, secret floor, re-gate, swap) at each masked level, then:
 *   - every cell of every table of the target holds no needle (names, IBANs, the UID, the AHV numbers);
 *   - the raw bytes of the target file, its sidecars and every file left in the target's data root hold no needle
 *     (freed pages included), and the file has no free page;
 *   - no hex digest of the source (a file hash, a payload hash) and no `content_hash` of the source survives;
 *   - at `structure_synthetic` no distinctive amount survives, as a number or inside text;
 *   - the copy works: `dunning_fee_reverse` and `trial_balance` run, the audit chain verifies, derived keys still
 *     join the masked facts they were derived from (`entry_key` names the masked reference, `counterparty_key` the
 *     masked IBAN of the line).
 * Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { fixedClock } from '../../dist/core/clock.js';
import { envCopy } from '../../dist/core/landscape/index.js';
import { AT, DISTINCT_AMOUNTS, NEEDLES, landscape, must, scan } from './d253-book.mjs';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

/** Needles compared case-insensitively against raw bytes (lowercased once). */
const RAW_NEEDLES = [...new Set(NEEDLES.map((n) => n.toLowerCase()))];

/** Every file under `dir`, recursively. */
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

/** Every needle found in the raw bytes of every file of the target's data root, as `<file>: <needle>`. */
function rawHits(dbPath) {
  const hits = [];
  for (const p of filesUnder(dirname(dbPath))) {
    const text = readFileSync(p).toString('latin1').toLowerCase();
    for (const n of RAW_NEEDLES) if (text.includes(n)) hits.push(`${p.slice(dirname(dbPath).length + 1)}: ${n}`);
  }
  return hits;
}

/** Every hex run of 32 or more characters in a text cell of `db` (file hashes, payload hashes, digests). */
function hexDigests(db) {
  const out = new Set();
  for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    for (const c of db.pragma(`table_info("${t}")`)) {
      if (!/TEXT/i.test(c.type)) continue;
      for (const r of db.prepare(`SELECT "${c.name}" AS v FROM "${t}" WHERE typeof("${c.name}") = 'text'`).all()) {
        for (const m of r.v.matchAll(/[0-9a-fA-F]{32,}/g)) out.add(m[0].toLowerCase());
      }
    }
  }
  return out;
}

/** `table.column` of every INTEGER cell equal to an amount, and of every text cell holding its digits. */
function amountHits(db, amounts) {
  const hits = [];
  for (const { name: t } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    for (const c of db.pragma(`table_info("${t}")`)) {
      for (const a of amounts) {
        const n = db
          .prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE "${c.name}" = ? OR (typeof("${c.name}") = 'text' AND instr("${c.name}", ?) > 0)`)
          .get(a, String(a)).n;
        if (n > 0) hits.push(`${t}.${c.name}: ${a}`);
      }
    }
  }
  return hits;
}

/** The copied workspace on the target and a person's verbs over it. */
function onCopy(dstPath) {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ location: dstPath, clock });
  const ws = store.db.prepare('SELECT id FROM workspace ORDER BY rowid DESC LIMIT 1').get().id;
  const deps = { store, clock, ids: systemIdGen, actor: 'studio' };
  const c = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: ws, ...input });
  return { store, ws, c, db: store.db };
}

/** One agent_call row (an MCP call's arguments, verbatim), with the profile fields the rules must hide. */
function seedAgentCall(srcPath) {
  const db = new Database(srcPath);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  try {
    const ws = db.prepare('SELECT id FROM workspace ORDER BY rowid LIMIT 1').get().id;
    const cols = db.pragma('table_info("agent_call")').map((c) => c.name);
    const row = {
      id: 'agent_call_9001', workspace_id: ws, turn_id: 'agent_turn_9001', seq: 1, verb: 'payroll_profile_set', kind: 'write',
      args_json: JSON.stringify({ employeeId: 'employee_1', profile: { permit: 'N', nationality: 'SY', sex: 'm', civilStatus: 'geschieden', birthDate: '1984-03-17', workDays: 'Qwerztage', sourceTax: { canton: 'ZH', tariffCode: 'B2Y' } } }),
      mode: 'direct', decision_reason: 'auto', ok: 1, duration_ms: 1, at: '2026-06-15T08:00:00.000Z',
    };
    const keys = Object.keys(row).filter((k) => cols.includes(k));
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO agent_call (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => row[k]));
  } finally {
    db.close();
  }
}

function sourceFacts(srcPath) {
  const db = new Database(srcPath, { readonly: true });
  try {
    return {
      digests: hexDigests(db),
      contentHashes: db.prepare("SELECT content_hash AS h FROM bank_statement WHERE content_hash != ''").all().map((r) => r.h),
      entryKeys: db.prepare('SELECT entry_key AS k FROM bank_txn').all().map((r) => r.k),
    };
  } finally {
    db.close();
  }
}

for (const level of ['pseudonymize', 'structure_synthetic']) {
  test(`${level}: no real value survives in any cell or any byte of the copy, and the copy works`, () => {
    const l = landscape();
    try {
      const src = sourceFacts(l.srcPath);
      // Controls: the source holds every class the assertions below look for, so they can bite.
      assert.ok(rawHits(l.srcPath).length > 0, 'control: the source file holds the needles');
      assert.ok(src.digests.size > 0, 'control: the source holds hex digests');
      assert.ok(src.contentHashes.some((h) => /qwerz/i.test(h)), 'control: the source content_hash holds a payer name');
      const srcDb = new Database(l.srcPath, { readonly: true });
      assert.ok(amountHits(srcDb, DISTINCT_AMOUNTS).length > 0, 'control: the source holds the distinctive amounts');
      srcDb.close();

      // The agent's call log as MCP writes it (`core/agent/trace.ts`): a profile set with the sensitive fields.
      seedAgentCall(l.srcPath);
      const res = must(envCopy(l.deps, { source: 'src', target: 'dst', scope: 'instance', sanitize: level, confirmed: true }), 'env_copy');
      assert.equal(res.ok, true);

      // 1. Every cell.
      const t = onCopy(l.dstPath);
      try {
        assert.deepEqual(scan(t.db, NEEDLES), [], 'a real value survives in a cell of the masked copy');
        const digests = hexDigests(t.db);
        const kept = [...src.digests].filter((d) => digests.has(d));
        assert.deepEqual(kept, [], 'a hex digest of the source survives (confirmable against a guess)');
        const hashes = t.db.prepare('SELECT content_hash AS h FROM bank_statement').all().map((r) => r.h);
        for (const h of src.contentHashes) assert.ok(!hashes.includes(h), 'the source content_hash survives');
        for (const k of src.entryKeys) {
          const n = t.db.prepare('SELECT COUNT(*) AS n FROM bank_txn WHERE entry_key = ?').get(k).n;
          if (/qwerz/i.test(k)) assert.equal(n, 0, `the source entry_key ${k} survives`);
        }
        if (level === 'structure_synthetic') {
          assert.deepEqual(amountHits(t.db, DISTINCT_AMOUNTS), [], 'a real amount survives in the anonymised copy');
        } else {
          // D-ENV-9: pseudonymize keeps the amounts.
          const kept = t.db.prepare('SELECT COUNT(*) AS n FROM bank_txn WHERE amount_minor = ?').get(DISTINCT_AMOUNTS[0]).n;
          assert.equal(kept, 1, 'pseudonymize keeps the amounts');
        }

        // D00 US-D00.25: the item history still says which field changed, and its amounts moved with the item's own price.
        const hist = t.db.prepare("SELECT new_value AS v, (SELECT default_unit_price_minor FROM item WHERE id = h.item_id) AS now FROM item_history h WHERE field = 'default_unit_price_minor' ORDER BY seq").all();
        assert.equal(hist.length, 2, 'the masking itself is no item change');
        assert.equal(hist[1].v, hist[1].now);

        // 2. Derived keys join the masked facts they were derived from.
        for (const r of t.db.prepare('SELECT entry_key, entry_ref FROM bank_txn').all()) {
          if (r.entry_key.startsWith('nr:') && r.entry_ref !== null) {
            assert.equal(r.entry_key, `nr:${r.entry_ref}`, 'entry_key is re-derived from the masked bank reference');
          }
        }
        const ibanRule = t.db.prepare("SELECT counterparty_key FROM bank_standard WHERE counterparty_key LIKE 'iban:%'").get();
        assert.ok(ibanRule !== undefined, 'the IBAN rule is still an IBAN rule');
        const lineIbans = t.db.prepare('SELECT counterparty_iban AS i FROM bank_txn_detail WHERE counterparty_iban IS NOT NULL').all().map((r) => r.i);
        assert.ok(lineIbans.includes(ibanRule.counterparty_key.slice('iban:'.length)), 'counterparty_key names the masked IBAN of its line');

        // 2b. Code critic r1 MAJOR 1: the payroll profile rules hold in the profile AND in every JSON that carries
        //     the same fields (the agent's call log keeps the arguments of every MCP call verbatim).
        const profiles = t.db.prepare('SELECT data FROM payroll_profile').all().map((r) => JSON.parse(r.data));
        assert.ok(profiles.length >= 2, 'control: the copy holds the profiles');
        assert.ok(profiles.some((pr) => pr.workDays === 'mon,tue,wed-am'), 'the working days stay readable, or the copy would count an even week');
        assert.equal(t.db.prepare("SELECT value_json AS v FROM workspace_setting WHERE key = 'hr.public_holidays'").get().v, '"08-15, good_friday"', 'the list of public holidays stays readable');
        for (const pr of profiles) {
          assert.notEqual(pr.birthDate, '1984-03-17', 'the birth date is shifted');
          assert.ok(['B', 'C', 'G'].includes(pr.permit), `the permit is bucketed: ${pr.permit}`);
          assert.ok(['CH', 'DE'].includes(pr.nationality), `the nationality is bucketed: ${pr.nationality}`);
          if (pr.sex !== undefined) assert.equal(pr.sex, 'f');
          if (pr.sourceTax?.tariffCode !== undefined) assert.match(pr.sourceTax.tariffCode, /^[A-Z]\dN$/, 'no church membership');
        }
        const callArgs = t.db.prepare("SELECT args_json AS a FROM agent_call WHERE verb = 'payroll_profile_set'").all().map((r) => r.a).join('\n');
        assert.doesNotMatch(callArgs, /"permit":"N"|"nationality":"SY"|"sex":"m"|B2Y|1984-03-17|Qwerztage/, 'an agent call log keeps a profile field');

        // 3. The copy works.
        const runId = t.db.prepare('SELECT id FROM dunning_run WHERE workspace_id = ? LIMIT 1').get(t.ws).id;
        const rev = t.c('dunning_fee_reverse', { runId, reason: 'Gebühr erlassen', idempotencyKey: 'copy-rev' });
        assert.equal(rev.ok, true, `dunning_fee_reverse works on the copy: ${JSON.stringify(rev).slice(0, 400)}`);
        const tb = t.c('trial_balance', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
        assert.equal(tb.ok, true, `trial_balance works on the copy: ${JSON.stringify(tb).slice(0, 400)}`);
        const bs = t.c('balance_sheet', { asOf: '2026-12-31' });
        assert.equal(bs.ok, true, `balance_sheet works on the copy, so its fiscal year start was kept: ${JSON.stringify(bs).slice(0, 400)}`);
        const audit = t.c('get_audit_log', {});
        assert.equal(audit.ok, true);
        assert.equal(audit.chainVerified, true, 'the audit chain of the copy verifies');

        // 3b. D253 item 5: the copy holds no AHV number (`copies.ahv_numbers = blank`), so a hand-off that carries AHV
        //     numbers refuses and names every person (`payroll.export_missing_ahv = refuse`, the default of a book made
        //     after generation 32) instead of handing the provider empty fields; the refusal writes nothing.
        const people = t.db.prepare('SELECT id FROM employee WHERE workspace_id = ? ORDER BY id').all(t.ws).map((r) => r.id);
        assert.ok(people.length >= 2, 'control: the copy holds the employees');
        assert.deepEqual(t.db.prepare("SELECT COUNT(*) AS n FROM employee WHERE ahv_nr IS NOT NULL AND ahv_nr != ''").get().n, 0, 'the AHV numbers are blank');
        const exportsBefore = t.db.prepare('SELECT COUNT(*) AS n FROM payroll_handoff_exports').get().n;
        const handoff = t.c('payroll_handoff_export', { format: 'json', idempotencyKey: 'copy-handoff' });
        assert.equal(handoff.error, 'needs_ahv_number', `the hand-off on the copy refuses: ${JSON.stringify(handoff).slice(0, 300)}`);
        assert.deepEqual([...handoff.employeeIds].sort(), people, 'every person without a number is named');
        assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM payroll_handoff_exports').get().n, exportsBefore, 'a refusal writes no export');
      } finally {
        t.store.close();
      }

      // 4. Every byte of the target's data root, after the store is closed.
      assert.deepEqual(rawHits(l.dstPath), [], 'a real value survives in the bytes of the target data root');
      const raw = new Database(l.dstPath, { readonly: true });
      try {
        assert.equal(raw.pragma('freelist_count', { simple: true }), 0, 'the copy file has no free page');
      } finally {
        raw.close();
      }
    } finally {
      rmSync(l.dir, { recursive: true, force: true });
    }
  });

  test(`${level}: a mandate refresh over a raw copy leaves no real value in a freed page`, () => {
    const l = landscape();
    try {
      must(envCopy(l.deps, { source: 'src', target: 'dst', scope: 'instance', sanitize: 'raw', confirmed: true }), 'raw copy');
      assert.ok(rawHits(l.dstPath).length > 0, 'control: the raw copy holds the real values');
      const src = new Database(l.srcPath, { readonly: true });
      const ws = src.prepare('SELECT id FROM workspace ORDER BY rowid LIMIT 1').get().id;
      src.close();
      must(envCopy(l.deps, { source: 'src', target: 'dst', scope: `mandate:${ws}`, sanitize: level, confirmed: true }), 'mandate copy');
      assert.deepEqual(rawHits(l.dstPath), [], 'a real value of the dropped raw copy survives in the target bytes');
    } finally {
      rmSync(l.dir, { recursive: true, force: true });
    }
  });
}
