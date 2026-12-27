// A46 K2, US-A46.86 (r7, r8 N1): `group.ic_manual_posting` judges the MANUAL door only. The door is a frozen
// object compared by identity (`MANUAL_DOOR`), passed by the `post_entry` handler, its pre-draft screen and the
// `compose_entry` handler, nowhere else: never the source, never the scope. Every company and amount is invented.
//
// Mutants proven 20.12.2026, each run once against dist, seen red, restored:
// - the check keyed on the source (source === 'manual' instead of the door): source invoice passes, the bite red.
// - the check keyed on every caller of previewPostingLines (no door test): the invoice and the bank booking refuse.
// - judging by the line's account alone (no reversal exemption): the reversal refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { call } from './fixture.mjs';
import { icWorld, companyKey, post, entryCount, issueInvoiceOn, bookBankLineOnto, createAccount, flag, accountId, STUDIO, companyCensus, rowCount } from './k2-fixture.mjs';

const ROOT = new URL('../../', import.meta.url).pathname;

function tsFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? tsFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

/** The source without comments, so a comment naming the door is not a use of it. */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function refuseWorld() {
  const w = icWorld();
  const earlier = post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 480000, key: 'earlier', partner: w.S });
  assert.equal(earlier.ok, true, JSON.stringify(earlier));
  companyKey(w.deps, w.P, 'group.ic_manual_posting', 'refuse');
  return { ...w, earlier: earlier.entryId };
}

test('US-A46.86: under refuse every manual door refuses, whatever the source; nothing is posted and no key is spent', () => {
  const w = refuseWorld();
  const before = entryCount(w.deps, w.P);
  for (const source of ['manual', 'invoice', 'payment']) {
    const r = post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 10000, key: `m-${source}`, partner: w.S, source });
    assert.deepEqual([r.error, r.accounts], ['manual_posting_refused', ['1140']], `${source}: ${JSON.stringify(r)}`);
  }
  const batch = call(STUDIO(w.deps), 'post_entries', {
    workspaceId: w.P,
    items: [
      {
        date: '2026-07-01',
        source: 'manual',
        idempotencyKey: 'b-1',
        lines: [
          { account: '1140', debit: 10000, partner: w.S },
          { account: '3400', credit: 10000 },
        ],
      },
    ],
  });
  assert.equal(batch.ok, true, JSON.stringify(batch));
  assert.equal(batch.items[0].ok, false);
  assert.equal(batch.items[0].refusal.error, 'manual_posting_refused');
  const vorlage = call(STUDIO(w.deps), 'set_bank_standard', {
    workspaceId: w.P,
    scope: 'manual',
    label: 'Konzernverrechnung',
    legs: [
      { accountId: accountId(w.deps, w.P, '1140'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Betrag' } },
      { accountId: accountId(w.deps, w.P, '3400'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
    ],
    idempotencyKey: 'vorlage',
  });
  assert.equal(vorlage.ok, true, JSON.stringify(vorlage));
  const templated = call(STUDIO(w.deps), 'post_entry', { workspaceId: w.P, date: '2026-07-01', source: 'manual', template: { standardId: vorlage.standard.id, asks: { 0: 10000 } }, idempotencyKey: 't-1' });
  assert.equal(templated.error, 'manual_posting_refused', JSON.stringify(templated));
  const composed = call(STUDIO(w.deps), 'compose_entry', {
    workspaceId: w.P,
    mode: 'expand',
    date: '2026-07-01',
    lines: [
      { account: accountId(w.deps, w.P, '1140'), side: 'debit', amount: 10000, gross: false },
      { account: accountId(w.deps, w.P, '3400'), side: 'credit', amount: 10000, gross: false },
    ],
  });
  assert.equal(composed.verdict?.error, 'manual_posting_refused', JSON.stringify(composed));
  assert.equal(entryCount(w.deps, w.P), before, 'under refuse +0 for each manual post');
  // The key is not spent: with the setting back to allow the same key posts.
  companyKey(w.deps, w.P, 'group.ic_manual_posting', 'allow');
  assert.equal(post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 10000, key: 'm-manual', partner: w.S }).ok, true);
});

test('US-A46.86: under refuse the reversal, the invoice and the bank booking pass, +1 each; no other company changes', () => {
  const w = refuseWorld();
  createAccount(w.deps, w.P, '3410', 'Konzernerlöse', 'income');
  flag(w.deps, w.P, '3410');
  const others = [w.H, w.S].map((c) => companyCensus(w.deps, c));
  const before = entryCount(w.deps, w.P);
  const reversed = call(STUDIO(w.deps), 'reverse_entry', { workspaceId: w.P, entryId: w.earlier, idempotencyKey: 'rev' });
  assert.equal(reversed.ok, true, JSON.stringify(reversed));
  assert.equal(entryCount(w.deps, w.P), before + 1);
  const invoice = issueInvoiceOn(w.deps, w.P, '3410', 'inv');
  assert.equal(invoice.ok, true, JSON.stringify(invoice));
  assert.equal(entryCount(w.deps, w.P), before + 2);
  const bank = bookBankLineOnto(w.deps, w.P, '1140', 'bank');
  assert.equal(bank.ok, true, JSON.stringify(bank));
  assert.equal(entryCount(w.deps, w.P), before + 3);
  assert.deepEqual([w.H, w.S].map((c) => companyCensus(w.deps, c)), others);
  const outbox = w.deps.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ic_outbox'").get();
  if (outbox !== undefined) assert.equal(rowCount(w.deps, 'ic_outbox'), 0);
  // Every entry balances.
  const unbalanced = w.deps.store.db
    .prepare(
      'SELECT l.entry_id FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? GROUP BY l.entry_id HAVING SUM(l.base_debit_minor) <> SUM(l.base_credit_minor)',
    )
    .all(w.P);
  assert.deepEqual(unbalanced, []);
});

test('US-A46.86 census: MANUAL_DOOR is named only by registry.ts (post_entry and its prevalidate), compose-actions.ts (compose_entry) and the read of a Vorlage in vorlageSchedule.ts', () => {
  const src = join(ROOT, 'src');
  const users = tsFiles(src)
    .filter((f) => !f.endsWith(join('core', 'ledger', 'postEntry.ts')))
    .filter((f) => /\bMANUAL_DOOR\b/.test(code(readFileSync(f, 'utf8'))))
    .map((f) => relative(ROOT, f))
    .sort();
  assert.deepEqual(users, ['src/api/compose-actions.ts', 'src/api/registry.ts', 'src/core/ledger/vorlageSchedule.ts']);
  // registry.ts: every use sits inside the post_entry action and its prevalidate.
  const registry = code(readFileSync(join(src, 'api', 'registry.ts'), 'utf8'));
  const start = registry.indexOf("const postEntryAction = withPrevalidate(ctxAction(\n  'post_entry',");
  const end = registry.indexOf("attachable(postEntryAction, 'post_entry');");
  assert.ok(start > 0 && end > start, 'the post_entry action is where the census expects it');
  const uses = [...registry.matchAll(/\bMANUAL_DOOR\b/g)].map((m) => m.index).filter((i) => !registry.slice(Math.max(0, i - 200), i).includes('import {'));
  assert.ok(uses.length >= 3, `the handler, the template branch and the prevalidate: ${uses.length}`);
  for (const i of uses) assert.ok(i > start && i < end, `a MANUAL_DOOR use outside post_entry at offset ${i}`);
  // vorlageSchedule.ts (A06 US-A06.8): only as the last argument of `composeTemplate`, which reads and never posts; what a schedule
  // books goes through the `post_entry` handler, so its preview is judged as that post.
  const schedule = code(readFileSync(join(src, 'core', 'ledger', 'vorlageSchedule.ts'), 'utf8'));
  const reads = [...schedule.matchAll(/composeTemplate\(ctx, \{[^;]*\}, MANUAL_DOOR\);/g)].length;
  assert.equal(reads, 2);
  assert.equal([...schedule.matchAll(/\bMANUAL_DOOR\b/g)].length, reads + 1, 'the import and the two reads');
  // compose-actions.ts: two uses, a Vorlage and typed lines, in the compose_entry handler.
  const compose = code(readFileSync(join(src, 'api', 'compose-actions.ts'), 'utf8'));
  const composeUses = [...compose.matchAll(/\bMANUAL_DOOR\b/g)].map((m) => m.index).filter((i) => !compose.slice(Math.max(0, i - 200), i).includes('import {'));
  assert.equal(composeUses.length, 2);
  assert.ok(compose.lastIndexOf("'compose_entry'", composeUses[0]) > 0);
  // The forwarding engine files never name it.
  for (const f of ['core/banking/bankTemplates.ts', 'core/ledger/compose.ts']) {
    assert.equal(/\bMANUAL_DOOR\b/.test(code(readFileSync(join(src, f), 'utf8'))), false, f);
  }
  // The walk bites: a writer that imports the door is found.
  assert.equal(/\bMANUAL_DOOR\b/.test(code("import { MANUAL_DOOR } from '../ledger/postEntry.js';\npostEntry(ctx, input, MANUAL_DOOR);")), true);
  assert.equal(/\bMANUAL_DOOR\b/.test(code('// MANUAL_DOOR is named in a comment only')), false);
});
