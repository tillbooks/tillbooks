// @ts-nocheck
/**
 * D285 KR2 fix round 3 (L-30): «ohne Kostenstelle» reads the WHOLE reversal chain (KR2-R2-1), plus the two LOWs.
 *   R2-1   axis_missing_list hides an untagged line only when its chain (the entry, its posted reversal, the reversal
 *          of that, ..., the shared walk `reversalChainOf`) nets to zero over the members dated inside the range and
 *          in the line's fiscal year (A03 `fiscalYearOf`). Chains of length 1 to 4, a chain crossing `to`, chains
 *          crossing the fiscal-year boundary (start 07-01), a partial reversal (the engine refuses one), a reversal
 *          dated before its target and before `from` (R2-4), and another company's chain with forged colliding ids
 *          (§H-TENANT, the other company minted first).
 *   R2-2   the `costing.writeoff_axis` text says that carry_document_axis carries no cost centre in today's real use.
 *   R2-3   the old-style write-off (a credit note's residual, outside the VAT correction) under
 *          `costing.writeoff_axis` carry_document_axis carries no mark: listed under warn, refused under refuse.
 * The list reads only: every call leaves the journal byte-identical (append-only witness).
 * Fixtures are synthetic by construction: every company, account amount and date is invented (CHF, Rappen).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { accountAxisRuleSet, axisMissingList } from '../../dist/core/accounts/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { makeContext } from '../../dist/core/context.js';
import { KOSTENRECHNUNG_SETTINGS } from '../../dist/core/settings/kostenrechnungSettings.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, issueInvoice, GROSS_MINOR } from '../payments/support.mjs';

function world(name = 'Kettenprobe AG', key = 'kr2c-ws', shared = undefined) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const set = (k, value) => assert.equal(call('settings_set', { key: k, value, idempotencyKey: `set-${k}-${value}` }).ok, true);
  set('costing.account_rules', 'on');
  // Books hold reversals dated before their target (from before fix-reverse-early, or by this setting): the list has to read them.
  set('ledger.reverse_before_entry', 'allow');
  assert.equal(call('account_axis_rule_set', { accountId: accId('6500'), rule: 'required' }).ok, true);
  return { deps, db: deps.store.db, workspaceId, accId, call, set };
}
const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const post = (w, key, date, amount = 4200) =>
  ok(w.call('post_entry', { date, description: 'Kette', source: 'manual', idempotencyKey: key, lines: [{ account: w.accId('6500'), debit: amount }, { account: w.accId('1020'), credit: amount }] }), key).entryId;
const rev = (w, entryId, date, key) => ok(w.call('reverse_entry', { entryId, date, idempotencyKey: key }), key).reversalId;
const journalHash = (db) =>
  createHash('sha256')
    .update(JSON.stringify([db.prepare('SELECT * FROM journal_entry ORDER BY rowid').all(), db.prepare('SELECT * FROM journal_line ORDER BY rowid').all()]))
    .digest('hex');
/** The listed entry ids; asserts the list wrote nothing. */
const listed = (w, input = {}) => {
  const before = journalHash(w.db);
  const ids = ok(w.call('axis_missing_list', input)).lines.map((l) => l.entryId);
  assert.equal(journalHash(w.db), before, 'the list reads only');
  return ids;
};
/** The untagged amount standing on 6500 over [from, to], read straight off the posted rows. */
const standing = (w, from, to) =>
  w.db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = '6500' AND l.cost_center_id IS NULL AND e.date >= ? AND e.date <= ?`,
    )
    .get(w.workspaceId, from, to).n;

/** A chain of `length` members: A on 02.03.2026, then a reversal of the previous member every few days. */
function chain(w, tag, length, dates = ['2026-03-02', '2026-03-05', '2026-03-10', '2026-03-16']) {
  const ids = [post(w, `${tag}-0`, dates[0])];
  for (let i = 1; i < length; i += 1) ids.push(rev(w, ids[i - 1], dates[i], `${tag}-${i}`));
  return ids;
}

// ------------------------------------------------------------------------------------- R2-1: the whole chain

test('KR2-R2-1: chains of length 1, 2, 3 and 4: the line lists exactly when the chain leaves CHF 42.00 standing', () => {
  for (const length of [1, 2, 3, 4]) {
    const w = world();
    const [a] = chain(w, `len${length}`, length);
    const expected = length % 2 === 1 ? [a] : [];
    assert.equal(standing(w, '2026-01-01', '2026-12-31'), length % 2 === 1 ? 4200 : 0, `length ${length}: the books`);
    assert.deepEqual(listed(w), expected, `length ${length}, open to`);
    assert.deepEqual(listed(w, { to: '2026-12-31' }), expected, `length ${length}, to 31.12`);
    assert.deepEqual(listed(w, { from: '2026-03-01', to: '2026-03-31' }), expected, `length ${length}, March`);
    assert.equal(ok(w.call('axis_missing_list', {})).count, expected.length, `length ${length}: count`);
  }
});

test('KR2-R2-1: a chain of four crossing the range end: the list follows the members standing on or before to', () => {
  const w = world();
  const [a] = chain(w, 'cross', 4); // 02.03, 05.03, 10.03, 16.03
  const cases = [
    ['2026-03-02', [a]], // A only
    ['2026-03-04', [a]],
    ['2026-03-05', []], // A, B
    ['2026-03-09', []],
    ['2026-03-10', [a]], // A, B, C: revived
    ['2026-03-15', [a]],
    ['2026-03-16', []], // A, B, C, D
    ['2026-12-31', []],
  ];
  for (const [to, expected] of cases) {
    assert.deepEqual(listed(w, { to }), expected, `to ${to}`);
    assert.equal(standing(w, '2026-01-01', to) === 0, expected.length === 0, `to ${to}: the list agrees with the books`);
  }
});

test('KR2-R2-1: chains crossing the fiscal-year boundary (start 01.07): only the members in the line\'s own year count', () => {
  const w = world();
  ok(w.call('set_fiscal_config', { fiscalYearStart: '07-01' }));
  // P: A and B in FY 2025/26, C on 01.07.2026 (FY 2026/27). Within A's year the chain nets to zero.
  const p = chain(w, 'fy-p', 3, ['2026-06-10', '2026-06-20', '2026-07-01']);
  // Q: A in FY 2025/26, B and C in FY 2026/27. A's year holds A alone: listed for good.
  const q = chain(w, 'fy-q', 3, ['2026-06-11', '2026-07-02', '2026-07-03']);
  // R: A, B, C in FY 2025/26 (C revives on 30.06.2026, the year's last day), D on 01.07.2026: A's year ends at +1.
  const r = chain(w, 'fy-r', 4, ['2026-06-12', '2026-06-13', '2026-06-30', '2026-07-01']);
  // S: four members all in FY 2026/27, across the calendar year end: nets to zero inside the year.
  const s = chain(w, 'fy-s', 4, ['2026-12-30', '2026-12-31', '2027-01-01', '2027-06-30']);
  assert.deepEqual(listed(w), [q[0], r[0]], 'open to');
  assert.deepEqual(listed(w, { to: '2026-06-30' }), [q[0], r[0]], 'to the year end of 2025/26');
  assert.deepEqual(listed(w, { to: '2026-06-29' }), [q[0]], 'before R\'s revival: P and R net to zero');
  assert.deepEqual(listed(w, { from: '2026-07-01' }), [], 'the next year: S nets to zero inside it');
  assert.deepEqual(listed(w, { from: '2026-07-01', to: '2026-12-30' }), [s[0]], 'S before its storno');
  assert.deepEqual(listed(w, { from: '2026-07-01', to: '2026-12-31' }), [], 'S and its storno');
  assert.deepEqual(listed(w, { from: '2026-07-01', to: '2027-01-01' }), [s[0]], 'S revived on 01.01.2027, the same fiscal year');
  assert.deepEqual(listed(w, { from: '2026-07-01', to: '2027-06-30' }), [], 'S closed again on the year\'s last day');
  void p;
});

test('KR2-R2-1: a partial reversal does not exist: the engine refuses a part mirror and a second reversal, the line stays listed', () => {
  const w = world();
  const a = post(w, 'part-a', '2026-03-02', 4200);
  const before = journalHash(w.db);
  const ctx = makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'system', clock: w.deps.clock, ids: w.deps.ids });
  const half = postEntry(ctx, {
    date: '2026-03-05',
    source: 'reversal',
    reversesEntryId: a,
    description: 'Teilstorno',
    idempotencyKey: 'part-half',
    lines: [{ account: w.accId('1020'), debit: 2100 }, { account: w.accId('6500'), credit: 2100 }],
  });
  assert.equal(half.ok, false, JSON.stringify(half));
  assert.equal(half.error.code ?? half.error, 'not_a_mirror', JSON.stringify(half));
  assert.equal(journalHash(w.db), before, 'nothing written');
  assert.deepEqual(listed(w), [a]);
  const b = rev(w, a, '2026-03-05', 'part-b');
  assert.equal(w.call('reverse_entry', { entryId: a, date: '2026-03-06', idempotencyKey: 'part-b2' }).error, 'already_reversed');
  assert.deepEqual(listed(w), []);
  void b;
});

test('KR2-R2-4: a reversal dated before its target and before from does not close the range that holds only the line', () => {
  const w = world();
  const a = post(w, 'back-a', '2026-03-10');
  rev(w, a, '2026-03-01', 'back-r'); // a book may hold a storno dated before its target (reversalChain.ts)
  assert.deepEqual(listed(w), [], 'the whole year: the pair nets to zero');
  assert.deepEqual(listed(w, { from: '2026-03-05' }), [a], 'the range holds the line and not its storno');
  assert.equal(standing(w, '2026-03-05', '9999-12-31'), 4200);
});

test('KR2-R2-1: only posted members count: a draft row reversing the storno never revives the line', () => {
  const w = world();
  const [a, b] = chain(w, 'draft', 2);
  // The engine never writes a draft carrying reverses_entry_id (saveDraft writes NULL); this pins the walk's filter.
  w.db
    .prepare("INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES ('kr2c-draft-c', ?, '2026-03-12', 'draft', ?, 'reversal', '2026-03-12T00:00:00Z')")
    .run(w.workspaceId, b);
  assert.deepEqual(listed(w), [], 'A and B net to zero; the draft is no member');
  void a;
});

test('KR2-R2-1 §H-TENANT: the other company (minted first) with forged rows naming our ids never opens or closes our chain', () => {
  const deps = freshDeps();
  const o = world('Andere Kette AG', 'kr2c-o', deps);
  const theirs = chain(o, 'o', 2);
  const w = world('Unsere Kette AG', 'kr2c-w', deps);
  const closedPair = chain(w, 'w2', 2); // A, B: closed
  const open = chain(w, 'w1', 1); // A alone: open
  assert.deepEqual(listed(o), []);
  assert.deepEqual(listed(w), [open[0]]);
  const forge = o.db.prepare(
    "INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES (?, ?, '2026-03-20', 'posted', ?, 'reversal', '2026-03-20T00:00:00Z')",
  );
  // Their posted «reversal» of OUR storno B would revive our A if the walk crossed workspaces; theirs of our open A
  // would close it.
  forge.run('kr2c-forged-1', o.workspaceId, closedPair[1]);
  forge.run('kr2c-forged-2', o.workspaceId, open[0]);
  assert.deepEqual(listed(w), [open[0]], 'their rows change nothing in ours');
  // And ours never reach theirs: their closed pair stays closed while our rows name their ids.
  w.db
    .prepare("INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES ('kr2c-forged-3', ?, '2026-03-21', 'posted', ?, 'reversal', '2026-03-21T00:00:00Z')")
    .run(w.workspaceId, theirs[1]);
  assert.deepEqual(listed(o), []);
});

// -------------------------------------------------- R2-3: the old-style write-off under carry_document_axis

const tSet = (t, key, value) => assert.equal(settingsSet(t.ctx, { key, value, idempotencyKey: `r23-${key}-${value}-${Math.random()}` }).ok, true);
/** A refund payout of a full credit note, CHF 3.00 short and written off: the old-style write-off (no VAT pieces). */
function creditNoteResidual(t, key, beforePay = () => {}) {
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: `${key}-inv` });
  const cn = createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: `${key}-cn` });
  assert.equal(cn.ok, true, JSON.stringify(cn));
  assert.equal(issueCreditNote(t.ctx, { creditNoteId: cn.document.id, idempotencyKey: `${key}-cn-i` }).ok, true);
  beforePay();
  return recordPayment(t.ctx, {
    direction: 'outgoing',
    date: '2026-07-19',
    amountMinor: GROSS_MINOR - 300,
    bankAccountId: t.bankId,
    counterpartyId: t.customerId,
    allocations: [{ documentId: cn.document.id, amountMinor: GROSS_MINOR - 300, writeOffMinor: 300 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: `${key}-pay`,
  });
}
const line3805 = (t, entryId) =>
  t.store.db
    .prepare("SELECT l.credit_minor AS c, l.cost_center_id AS cc, l.axis_exempt AS ex FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '3805'")
    .all(entryId)
    .map((r) => ({ ...r }));

test('KR2-R2-3: the old-style write-off (a credit note\'s residual) carries the mark under exempt and none under carry_document_axis', () => {
  const t = setup();
  tSet(t, 'costing.account_rules', 'on');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  // exempt (default): the residual is the payment's difference, never listed.
  const e = creditNoteResidual(t, 'ex');
  assert.equal(e.ok, true, JSON.stringify(e));
  assert.deepEqual(line3805(t, e.entryId), [{ c: 300, cc: null, ex: 'difference' }]);
  assert.equal(axisMissingList(t.ctx, {}).count, 0);
  // carry_document_axis under warn: the credit note posts no cost centre, so the leg books untagged, unmarked, listed.
  tSet(t, 'costing.writeoff_axis', 'carry_document_axis');
  const c = creditNoteResidual(t, 'ca');
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.deepEqual(line3805(t, c.entryId), [{ c: 300, cc: null, ex: null }]);
  assert.deepEqual(axisMissingList(t.ctx, {}).lines.map((l) => l.entryId), [c.entryId]);
  // carry_document_axis under refuse: refused before any row is written.
  tSet(t, 'costing.missing_axis', 'refuse');
  let n = -1;
  const r = creditNoteResidual(t, 'rf', () => {
    n = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
  });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'missing_cost_centre', JSON.stringify(r));
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n, n, 'no row');
});

test('KR2-R2-2: the costing.writeoff_axis text says that carry_document_axis carries no cost centre today (en and de-CH)', () => {
  const def = KOSTENRECHNUNG_SETTINGS.find((d) => d.key === 'costing.writeoff_axis');
  assert.equal(def.default, 'exempt');
  assert.match(def.description.en, /Today no invoice posts a cost centre \(that comes with KR4\) and a write-off on a supplier bill is refused/);
  assert.match(def.description['de-CH'], /Heute bucht keine Rechnung eine Kostenstelle \(das kommt mit KR4\)/);
  assert.doesNotMatch(def.description.en, /invoice or bill it settles/);
  assert.doesNotMatch(def.description['de-CH'], /ß/);
});
