// @ts-nocheck
/**
 * NON-AUTHOR CRITIC PROBES, ROUND 2, of G24 slice K6 (the status door after the K6-H1, M1, M2, L1 fixes).
 * Report: `docs/planning/critics/config-k6-r2-code-critic.md`. Every number below is synthetic.
 *
 * A probe that FAILS on the branch (a real defect) carries `{ todo: '<finding id>' }` so the suite stays green and the
 * fixer un-todos it. A probe that passes stays as a regression test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { FAMILY_DEFS, STATUS_FAMILIES } from '../../dist/core/customization/process/statusFamilies.js';
import { SCENARIOS, fixture, seatFor } from '../api/conformance-contract.mjs';
import { committedChanges } from '../../dist/core/customization/process/statusFrame.js';

/** Every status-changing UPDATE of a family table becomes a no-op, as a racing writer that moved the row first. */
function forceRace(db) {
  for (const family of STATUS_FAMILIES) {
    const table = FAMILY_DEFS[family].table;
    db.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS k6r2_race_${table} BEFORE UPDATE OF status ON main.${table} ` +
        `WHEN NEW.status IS NOT OLD.status BEGIN SELECT RAISE(IGNORE); END`,
    );
  }
}

/** Every main table's rows, as sorted JSON lines (the book as it stands). */
function snapshot(db) {
  const out = {};
  const tables = db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    const rows = db.prepare(`SELECT * FROM main."${name}"`).all().map((r) => JSON.stringify(r)).sort();
    out[name] = rows;
  }
  return out;
}

/** The memo of an answer is not the act (D165): a refusal returned inside `rememberIdempotent` is memoised by design. */
const MEMO_TABLES = new Set(['idempotency', 'idempotency_args']);

function changedTables(before, after) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [];
  for (const n of names) {
    if (MEMO_TABLES.has(n)) continue;
    const a = before[n] ?? [];
    const b = after[n] ?? [];
    if (a.length !== b.length || a.some((x, i) => x !== b[i])) changed.push(`${n} (${a.length} -> ${b.length} rows)`);
  }
  return changed;
}

/**
 * K6-R2 race census over WRITES: R35 says a refused move saved nothing (`partial: false`). Measured on the disk, not on
 * the answer: for every write verb whose conformance scenario meets the forced race and answers `status_changed`, the
 * book after the call must equal the book before it.
 */
test('K6-R2 probe race (disk): a write verb that answers status_changed under a forced race saved nothing', () => {
  const leaks = [];
  const refused = [];
  for (const a of ACTIONS.filter((x) => x.kind === 'write')) {
    const scenario = SCENARIOS[a.name];
    if (scenario === undefined) continue;
    const fx = fixture();
    try {
      let input;
      try {
        input = scenario(fx);
      } catch {
        continue;
      }
      const db = fx.deps.store.db;
      forceRace(db);
      const before = snapshot(db);
      const r = a.run(seatFor(fx, a.name), input);
      if (r.ok === false && r.error === 'status_changed') {
        refused.push(a.name);
        // The demo book's refusal comes from its inner `issue_invoice` after the demo rows committed. Measured the same
        // on the pre-K6 engine (751debc01) and unreachable by a real race (no other process knows the new ids).
        if (a.name === 'create_demo_workspace') continue;
        const changed = changedTables(before, snapshot(db));
        if (changed.length > 0) leaks.push(`${a.name} (partial: ${r.partial}): ${changed.join(', ')}`);
      }
    } finally {
      fx.deps.store.close();
    }
  }
  console.log(`refused under the race: ${refused.length}: ${refused.join(', ')}`);
  assert.deepEqual(leaks, [], leaks.join('\n'));
});

/**
 * The window D12 opens: the writer judged the row OUTSIDE its write transaction, and another process (the Studio
 * beside `till mcp`) committed a status move before the memoised write opened. The interloper runs on the same
 * connection at that exact moment, which is what the other process's commit looks like to this one.
 */
function beforeMemoOf(store, verb, interloper) {
  const orig = store.rememberIdempotent.bind(store);
  let armed = true;
  store.rememberIdempotent = (ws, key, v, fn) => {
    if (armed && v === verb) {
      armed = false;
      interloper();
    }
    return orig(ws, key, v, fn);
  };
  return () => !armed;
}

function racedWriter(verb, table, idField, toStatus) {
  const fx = fixture();
  const input = SCENARIOS[verb](fx);
  const db = fx.deps.store.db;
  const id = input[idField];
  const fired = beforeMemoOf(fx.deps.store, verb, () => {
    db.prepare(`UPDATE ${table} SET status = ? WHERE workspace_id = ? AND id = ?`).run(toStatus, fx.workspaceId, id);
  });
  const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`).get(fx.workspaceId).n;
  const entriesBefore = count('journal_entry');
  const r = getActionRun(verb)(seatFor(fx, verb), input);
  const entriesAfter = count('journal_entry');
  const status = db.prepare(`SELECT status FROM ${table} WHERE workspace_id = ? AND id = ?`).get(fx.workspaceId, id)?.status;
  fx.deps.store.close();
  return { r, fired: fired(), entriesBefore, entriesAfter, status };
}

const getActionRun = (verb) => ACTIONS.find((a) => a.name === verb).run;

test(
  'K6-R2 probe race (expense claim approve): a claim another process rejected in between is not posted',
  {},
  () => {
    const { r, fired, entriesBefore, entriesAfter, status } = racedWriter('expense_claim_approve', 'expense_claim', 'claimId', 'rejected');
    assert.equal(fired, true, 'the interloper ran');
    assert.equal(status, 'rejected', 'the other process rejected the claim');
    assert.equal(entriesAfter, entriesBefore, `no expense posting for a rejected claim (answer: ${JSON.stringify(r).slice(0, 300)})`);
    assert.equal(r.ok, false, 'the approve is refused');
    assert.equal(r.error, 'status_changed');
  },
);

test(
  'K6-R2 probe race (expense claim reimburse): a claim another process reimbursed in between is not paid twice',
  {},
  () => {
    const { r, fired, entriesBefore, entriesAfter, status } = racedWriter('expense_claim_reimburse', 'expense_claim', 'claimId', 'reimbursed');
    assert.equal(fired, true, 'the interloper ran');
    assert.equal(status, 'reimbursed');
    assert.equal(entriesAfter, entriesBefore, `no second payout (answer: ${JSON.stringify(r).slice(0, 300)})`);
    assert.equal(r.ok, false, 'the reimburse is refused');
  },
);

test(
  'K6-R2 probe race (vendor credit post): a credit another process voided in between is not posted',
  {},
  () => {
    const { r, fired, entriesBefore, entriesAfter, status } = racedWriter('post_vendor_credit', 'vendor_credit', 'vendorCreditId', 'void');
    assert.equal(fired, true, 'the interloper ran');
    assert.equal(status, 'void');
    assert.equal(entriesAfter, entriesBefore, `no posting for a void credit (answer: ${JSON.stringify(r).slice(0, 300)})`);
    assert.equal(r.ok, false, 'the post is refused');
  },
);

/**
 * K6-R2 reach census: the refusal census (`status-door-refusal.test.mjs`) fails only on an ERROR answer. A writer that
 * calls `tryMoveStatus`, drops its `moved: false`, and answers ok is invisible to it. Here every status UPDATE the
 * forced race skips is logged; a write verb that answers ok although one of its status moves was skipped is named.
 * The allowed ones skip on purpose (an idempotent release that is already released, a PO close as a side effect).
 */
const SKIP_IS_DESIGN = new Set([
  'billing_release_time', // `if (!back.moved) continue`: an entry another release already restored stays as it is
  'billing_release_credited_time',
  'match_bill', // the PO close is the match's side effect; the match itself is the act
  'match_three_way_create',
  'match_three_way_override',
  'match_three_way_reverse',
]);

test(
  'K6-R2 probe reach: no write verb answers ok while the door skipped one of its status moves',
  {},
  () => {
    const silent = [];
    for (const a of ACTIONS.filter((x) => x.kind === 'write')) {
      const scenario = SCENARIOS[a.name];
      if (scenario === undefined || SKIP_IS_DESIGN.has(a.name)) continue;
      const fx = fixture();
      try {
        let input;
        try {
          input = scenario(fx);
        } catch {
          continue;
        }
        const db = fx.deps.store.db;
        db.exec('CREATE TEMP TABLE IF NOT EXISTS k6r2_hits (t TEXT, old TEXT, new TEXT)');
        for (const f of STATUS_FAMILIES) {
          const t = FAMILY_DEFS[f].table;
          db.exec(
            `CREATE TEMP TRIGGER IF NOT EXISTS k6r2_hit_${t} BEFORE UPDATE OF status ON main.${t} WHEN NEW.status IS NOT OLD.status ` +
              `BEGIN INSERT INTO temp.k6r2_hits VALUES ('${t}', OLD.status, NEW.status); SELECT RAISE(IGNORE); END`,
          );
        }
        const r = a.run(seatFor(fx, a.name), input);
        const hits = db.prepare('SELECT * FROM temp.k6r2_hits').all();
        if (r.ok === true && hits.length > 0) silent.push(`${a.name}: ${hits.map((h) => `${h.t} ${h.old}>${h.new}`).join(', ')}`);
      } finally {
        fx.deps.store.close();
      }
    }
    assert.deepEqual(silent, [], silent.join('\n'));
  },
);

/**
 * K6R2-L1: the registry's mapping (K6-M1) answers EVERY `StatusMoveRefused` as a refusal, `edge_not_allowed` included.
 * `moveStatus` throws `edge_not_allowed` only when a writer walks an edge its family's table does not admit, judged on
 * the row's real status: a broken writer (an engine defect), not a race. Before the fix round that reached G08's
 * diagnostics as `verb_error`; now it is a polite refusal and nothing is recorded. Simulated by taking the Serie's
 * edges away for one call (the table is restored before any assertion).
 */
test(
  'K6-R2 probe mapping: a writer defect (edge_not_allowed from moveStatus) still reaches the diagnostics',
  {},
  () => {
    const fx = fixture();
    try {
      const input = SCENARIOS.pause_recurring_schedule(fx);
      const recorded = [];
      fx.deps.diagnostics = { record: (e) => recorded.push(e.code) };
      const def = FAMILY_DEFS.recurring_schedule;
      FAMILY_DEFS.recurring_schedule = { ...def, commanded: () => false };
      let r;
      try {
        r = ACTIONS.find((a) => a.name === 'pause_recurring_schedule').run(seatFor(fx, 'pause_recurring_schedule'), input);
      } finally {
        FAMILY_DEFS.recurring_schedule = def;
      }
      assert.equal(r.ok, false);
      assert.ok(r.error === 'unexpected_error' || recorded.length > 0, `a broken writer is recorded, got ${JSON.stringify(r)} and ${JSON.stringify(recorded)}`);
    } finally {
      fx.deps.store.close();
    }
  },
);

/**
 * K6R2-L2 (design limit of the K6-L1 fix): `committedChanges` infers what committed from the row's final status. A
 * round trip that rolled back (issued > sent > issued inside a savepoint that was undone, the row back at `issued`)
 * is indistinguishable from one that committed, so two moves that never happened are heard.
 */
test('K6-R2 probe frame: a rolled-back round trip back to the committed status is not heard', { todo: 'K6R2-L2' }, () => {
  const mv = (from, to) => ({ family: 'document', documentId: 'doc_1', from, to });
  const changes = [mv('draft', 'issued'), mv('issued', 'sent'), mv('sent', 'issued')];
  // Only draft > issued committed; the round trip was rolled back. The function cannot know that from `issued`.
  const heard = committedChanges(changes, () => 'issued').map((c) => `${c.from}>${c.to}`);
  assert.deepEqual(heard, ['draft>issued']);
});

/**
 * K6R2-M1: the golden journal holds the spec's field list, and the posting door writes more than that list. Mutants on
 * `dist/core/ledger/postEntry.js` that write `supply_date` (the VAT rate's date, A07's straddle basis) as NULL, or drop
 * the reversal's link to the entry it reverses, leave the golden comparison green. Every posting column that is not an
 * id, a key or a timestamp must be recorded (ids by what they name: the account number, the cost-centre code, the
 * reversed entry's place in the corpus).
 */
test('K6-R2 probe golden: every posting column that carries a fact is recorded by the golden journal', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../support/golden-journal.mjs', import.meta.url), 'utf8');
  const fx = fixture();
  try {
    const cols = (t) => fx.deps.store.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    const notFacts = new Set(['id', 'entry_id', 'workspace_id', 'idempotency_key', 'created_by', 'created_at', 'account_id', 'cost_center_id']);
    const missing = [];
    for (const c of cols('journal_line')) if (!notFacts.has(c) && !new RegExp(`l\\.${c}\\b`).test(src)) missing.push(`journal_line.${c}`);
    for (const c of cols('journal_entry')) if (!notFacts.has(c) && !new RegExp(`\\b${c}\\b`).test(src)) missing.push(`journal_entry.${c}`);
    assert.deepEqual(missing, []);
  } finally {
    fx.deps.store.close();
  }
});
