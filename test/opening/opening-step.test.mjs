// @ts-nocheck
// A04, the opening-balance STEP (owner, 02.12.2026): the engine half of `/opening-balance`.
//
// What this suite holds, each claim on ROWS or on the ledger and never on a return value alone:
//
//   1. `preview_opening_balances` shows EXACTLY the entry `set_opening_balances` then posts (lines, sides,
//      the clarification line), refuses what the post refuses, and writes nothing.
//   2. The D213 digest binds the post to its preview: a set that moved between the two refuses
//      `preview_stale` and writes nothing.
//   3. MONEY-PATH INVARIANTS (drafted by the capability author; the non-author critic confirms they bite):
//      balanced or refused; a double submit under one key posts once (idempotent on ROWS); the correction
//      is a reversal that leaves the original entry's rows untouched (append-only); a second opening entry
//      is refused while one stands; §H-TENANT on every read and write here.
//   4. `origin` (a migrated entry is `migration`, its correction belongs to the migration) and
//   `openingYears` (liveness decides, as the write guard decides).
//   5. The D172 setting `ledger.opening_difference_account` moves the suggestion and nothing else.
//   6. `read_opening_import_file` reads a CSV or XLSX Saldenliste into rows the import preview takes.
//
// Synthetic data only: every account, amount and name below is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { liveOpeningYears } from '../../dist/core/ledger/openingBalances.js';
import { suggestOpeningMapping } from '../../dist/core/ledger/openingImportFile.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { xlsxBook } from '../banking/xlsx-support.mjs';
import { grantRealBackup } from '../migration/backup-support.mjs';

/** A workspace plus `call` / `rest` bound to it. `seed` keeps two workspaces in one store apart. */
function fixture(deps = freshDeps(), seed = 'ws', name = 'Muster Holz GmbH') {
  const { workspaceId, accId } = mintWorkspace(deps, name, seed);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const rest = (verb, input = {}) => handleRest(verb, { workspaceId, ...input }, deps);
  return { deps, workspaceId, accId, call, rest };
}

function addContra(fx, number = '9100') {
  const r = fx.call('create_account', { number, name: 'Eröffnungsbilanz', type: 'equity', idempotencyKey: `contra-${number}` });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.accountId;
}

/** Row counts across the WHOLE store and for one workspace: the "writes nothing" / "posts once" claims. */
function rows(deps, workspaceId) {
  const one = (sql, ...a) => deps.store.db.prepare(sql).get(...a).c;
  return {
    entries: one('SELECT COUNT(*) AS c FROM journal_entry WHERE workspace_id = ?', workspaceId),
    lines: one('SELECT COUNT(*) AS c FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?', workspaceId),
    allEntries: one('SELECT COUNT(*) AS c FROM journal_entry'),
  };
}

/** The posted legs of one entry, by account number, as `{ number, debitMinor, creditMinor }`. */
function legs(deps, entryId) {
  return deps.store.db
    .prepare(
      `SELECT a.number AS number, l.debit_minor AS debitMinor, l.credit_minor AS creditMinor
         FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number`,
    )
    .all(entryId);
}

/** The full journal_line rows of one entry, for the append-only claim (every column, not a sum). */
function rawLines(deps, entryId) {
  return deps.store.db.prepare('SELECT * FROM journal_line WHERE entry_id = ? ORDER BY id').all(entryId);
}

function balanced(fx) {
  return [
    { account: '1020', debitMinor: 1250000 },
    { account: '1100', debitMinor: 340000 },
    { account: '2000', creditMinor: 190000 },
    { account: '2800', creditMinor: 1400000 },
  ];
}

const AS_OF = '2026-01-01';

// --- 0. a carried year (critic SHOULD-2, 02.12.2026) ------------------------------------------------

test('INVARIANT carried year refused: after a real close_year, preview and post of the next year both refuse carried_forward, writing nothing', () => {
  const fx = fixture(freshDeps('2027-02-15T00:00:00.000Z'));
  const first = fx.call('set_opening_balances', { lines: balanced(fx), asOf: AS_OF, idempotencyKey: 'cy-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const closed = fx.call('close_year', { year: '2026', idempotencyKey: 'cy-close' });
  assert.equal(closed.ok, true, JSON.stringify(closed));

  const y27 = fx.call('get_opening_balances', { year: '2027' });
  assert.equal(y27.source, 'carried_forward');
  assert.deepEqual(y27.openingYears, ['2026'], 'the 2026 opening still stands');
  assert.equal(y27.reversible, false);

  const before = rows(fx.deps, fx.workspaceId);
  const next = [{ account: '1020', debitMinor: 100000 }, { account: '2800', creditMinor: 100000 }];
  const preview = fx.call('preview_opening_balances', { lines: next, asOf: '2027-01-01' });
  const post = fx.call('set_opening_balances', { lines: next, asOf: '2027-01-01', idempotencyKey: 'cy-2' });
  assert.equal(preview.ok, false);
  assert.equal(preview.error, 'carried_forward', 'the preview refuses a carried year by the code the post uses');
  assert.equal(post.error, preview.error);
  assert.equal(preview.carriedFromYear, '2026');
  assert.deepEqual(rows(fx.deps, fx.workspaceId), before, 'neither call wrote a row');

  // The 2026 entry still reads, but its date is sealed: a storno there is refused, so the read says so.
  const y26 = fx.call('get_opening_balances', { year: '2026' });
  assert.equal(y26.source, 'entry');
  assert.equal(y26.reversible, false, 'a storno into the sealed year would be refused period_locked');
  const storno = fx.call('reverse_entry', { entryId: first.entryId, date: AS_OF, idempotencyKey: 'cy-rev' });
  assert.equal(storno.error, 'period_locked', 'the reversible flag tells the truth about the storno');
});

// --- 1. the preview is the post ---------------------------------------------------------------------

test('preview_opening_balances shows exactly the legs set_opening_balances posts, and writes nothing', () => {
  const fx = fixture();
  const before = rows(fx.deps, fx.workspaceId);
  const preview = fx.call('preview_opening_balances', { lines: balanced(fx), asOf: AS_OF, reference: 'Inventar 2025' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.deepEqual(rows(fx.deps, fx.workspaceId), before, 'a preview writes no row');
  assert.equal(preview.differenceMinor, 0);
  assert.equal(preview.totalDebitMinor, 1590000);
  assert.equal(preview.totalCreditMinor, 1590000);
  assert.ok(preview.lines.every((l) => l.role === 'position'), 'a set that ties out has no difference line');
  const named = preview.lines.find((l) => l.number === '1020');
  const chartName = fx.deps.store.db.prepare('SELECT name FROM account WHERE workspace_id = ? AND number = ?').get(fx.workspaceId, '1020').name;
  assert.equal(named.name, chartName, 'the line carries the chart name, read from the chart');

  const posted = fx.call('set_opening_balances', { lines: balanced(fx), asOf: AS_OF, reference: 'Inventar 2025', idempotencyKey: 'ob-1', expectPreviewSha256: preview.previewSha256 });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  assert.deepEqual(
    legs(fx.deps, posted.entryId),
    preview.lines.map((l) => ({ number: l.number, debitMinor: l.debitMinor, creditMinor: l.creditMinor })).sort((a, b) => a.number.localeCompare(b.number)),
    'the posted legs are the previewed lines, one for one',
  );
});

test('a difference booked to the named account: the preview marks the line, and the post books that line', () => {
  const fx = fixture();
  addContra(fx);
  const lines = [...balanced(fx), { account: '1500', debitMinor: 12345 }];
  const preview = fx.call('preview_opening_balances', { lines, asOf: AS_OF, differenceAccount: '9100' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const diff = preview.lines.filter((l) => l.role === 'difference');
  assert.deepEqual(diff.map((l) => [l.number, l.debitMinor, l.creditMinor]), [['9100', 0, 12345]], 'debit-heavy: the clarification is a CREDIT of the difference');
  assert.equal(preview.totalDebitMinor, preview.totalCreditMinor, 'the previewed entry ties out');
  const posted = fx.call('set_opening_balances', { lines, asOf: AS_OF, differenceAccount: '9100', idempotencyKey: 'ob-d', expectPreviewSha256: preview.previewSha256 });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  assert.deepEqual(legs(fx.deps, posted.entryId).find((l) => l.number === '9100'), { number: '9100', debitMinor: 0, creditMinor: 12345 });
});

// --- 2. balanced or refused, in the preview and the post alike ------------------------------------

test('INVARIANT balanced or refused: an unbalanced set is refused by preview and post alike, with no row written', () => {
  const fx = fixture();
  const lines = [{ account: '1020', debitMinor: 100000 }, { account: '2800', creditMinor: 99999 }];
  const before = rows(fx.deps, fx.workspaceId);
  const preview = fx.call('preview_opening_balances', { lines, asOf: AS_OF });
  const post = fx.call('set_opening_balances', { lines, asOf: AS_OF, idempotencyKey: 'ub-1' });
  for (const r of [preview, post]) {
    assert.equal(r.ok, false);
    assert.equal(r.error, 'unbalanced');
    assert.equal(r.differenceMinor, 1, 'the signed Rappen difference, debit-heavy positive');
    assert.equal(r.differenceAccountHint, '9100', 'the D172 default suggestion');
  }
  assert.deepEqual(rows(fx.deps, fx.workspaceId), before, 'nothing posted');
  // The refused key did not burn: the corrected set posts under it.
  const fixed = fx.call('set_opening_balances', { lines: [{ account: '1020', debitMinor: 100000 }, { account: '2800', creditMinor: 100000 }], asOf: AS_OF, idempotencyKey: 'ub-1' });
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
});

test('D172: ledger.opening_difference_account moves the suggestion only; nothing is ever plugged', () => {
  const fx = fixture();
  addContra(fx, '2990');
  const lines = [{ account: '1020', debitMinor: 100000 }, { account: '2800', creditMinor: 90000 }];
  assert.equal(fx.call('settings_set', { key: 'ledger.opening_difference_account', value: '2990', idempotencyKey: 's-1' }).ok, true);
  assert.equal(fx.call('preview_opening_balances', { lines, asOf: AS_OF }).differenceAccountHint, '2990');
  const refused = fx.call('set_opening_balances', { lines, asOf: AS_OF, idempotencyKey: 'p-1' });
  assert.equal(refused.error, 'unbalanced', 'the setting never books a difference by itself, even when the account exists');
  assert.equal(refused.differenceAccountHint, '2990');
  assert.equal(rows(fx.deps, fx.workspaceId).entries, 0);
  assert.equal(fx.call('settings_reset', { key: 'ledger.opening_difference_account', idempotencyKey: 's-2' }).ok, true);
  assert.equal(fx.call('preview_opening_balances', { lines, asOf: AS_OF }).differenceAccountHint, '9100');
});

// --- 3. the digest --------------------------------------------------------------------------------

test('D213: a set changed after its preview refuses preview_stale and writes nothing', () => {
  const fx = fixture();
  const preview = fx.call('preview_opening_balances', { lines: balanced(fx), asOf: AS_OF });
  const changed = balanced(fx).map((l) => (l.account === '1020' ? { account: '1020', debitMinor: 1250100 } : l.account === '2800' ? { account: '2800', creditMinor: 1400100 } : l));
  const before = rows(fx.deps, fx.workspaceId);
  const r = fx.call('set_opening_balances', { lines: changed, asOf: AS_OF, idempotencyKey: 'st-1', expectPreviewSha256: preview.previewSha256 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'preview_stale');
  assert.deepEqual(rows(fx.deps, fx.workspaceId), before);
  // A changed date is a changed question too (the digest covers the input, not just the answer).
  const r2 = fx.call('set_opening_balances', { lines: balanced(fx), asOf: '2026-01-02', idempotencyKey: 'st-2', expectPreviewSha256: preview.previewSha256 });
  assert.equal(r2.error, 'preview_stale');
  assert.deepEqual(rows(fx.deps, fx.workspaceId), before);
});

// --- 4. idempotent on ROWS ------------------------------------------------------------------------

test('INVARIANT idempotent on rows: a double submit (same key, same digest) posts ONE entry, over MCP and REST', () => {
  const fx = fixture();
  const preview = fx.call('preview_opening_balances', { lines: balanced(fx), asOf: AS_OF });
  const input = { lines: balanced(fx), asOf: AS_OF, idempotencyKey: 'dbl-1', expectPreviewSha256: preview.previewSha256 };
  const first = fx.call('set_opening_balances', input);
  const afterFirst = rows(fx.deps, fx.workspaceId);
  const second = fx.call('set_opening_balances', input);
  // The Studio's door: REST as a person (an agent seat would draft a Vorschlag instead, D158).
  const third = handleRest('set_opening_balances', { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'studio' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.entryId, first.entryId);
  assert.equal(third.body.entryId, first.entryId);
  assert.deepEqual(rows(fx.deps, fx.workspaceId), afterFirst, 'the replays wrote no row');
  assert.equal(afterFirst.entries, 1);
});

// --- 5. no second opening entry, and the correction is a reversal ---------------------------------

test('INVARIANT one opening entry: a second set under a NEW key is refused by preview and post while one stands', () => {
  const fx = fixture();
  const first = fx.call('set_opening_balances', { lines: balanced(fx), asOf: AS_OF, idempotencyKey: 'one-1' });
  assert.equal(first.ok, true);
  const before = rows(fx.deps, fx.workspaceId);
  const again = [{ account: '1500', debitMinor: 1000 }, { account: '2800', creditMinor: 1000 }];
  for (const r of [fx.call('preview_opening_balances', { lines: again, asOf: AS_OF }), fx.call('set_opening_balances', { lines: again, asOf: AS_OF, idempotencyKey: 'one-2' })]) {
    assert.equal(r.error, 'opening_balance_already_set');
    assert.equal(r.entryId, first.entryId, 'names the entry that stands');
  }
  assert.deepEqual(rows(fx.deps, fx.workspaceId), before);
});

test('INVARIANT append-only: the correction is a storno; the original rows stay byte-identical; a fresh set then posts', () => {
  const fx = fixture();
  const first = fx.call('set_opening_balances', { lines: balanced(fx), asOf: AS_OF, idempotencyKey: 'ap-1' });
  const original = rawLines(fx.deps, first.entryId);
  const originalEntry = fx.deps.store.db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(first.entryId);

  const storno = fx.call('reverse_entry', { entryId: first.entryId, idempotencyKey: 'ap-rev' });
  assert.equal(storno.ok, true, JSON.stringify(storno));
  const read = fx.call('get_opening_balances', { year: '2026' });
  assert.equal(read.source, 'none', 'a reversed position no longer stands');
  assert.deepEqual(read.openingYears, []);

  const corrected = [{ account: '1020', debitMinor: 1300000 }, { account: '2800', creditMinor: 1300000 }];
  const second = fx.call('set_opening_balances', { lines: corrected, asOf: AS_OF, idempotencyKey: 'ap-2' });
  assert.equal(second.ok, true, JSON.stringify(second));

  assert.deepEqual(rawLines(fx.deps, first.entryId), original, 'the original lines are untouched, column for column');
  assert.deepEqual(fx.deps.store.db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(first.entryId), originalEntry, 'the original entry row is untouched');
  // Three entries stand in the journal: the original, its mirror, the corrected one. The ledger nets to the corrected set.
  assert.equal(rows(fx.deps, fx.workspaceId).entries, 3);
  const net = fx.deps.store.db
    .prepare(`SELECT SUM(l.base_debit_minor - l.base_credit_minor) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '1020'`)
    .get(fx.workspaceId).n;
  assert.equal(net, 1300000);
  assert.equal(fx.call('get_opening_balances', { year: '2026' }).entryId, second.entryId);
});

test('openingYears follows liveness: a reversed entry drops out, a reversed reversal comes back', () => {
  const fx = fixture();
  const first = fx.call('set_opening_balances', { lines: balanced(fx), asOf: AS_OF, idempotencyKey: 'ly-1' });
  assert.deepEqual(fx.call('get_opening_balances', {}).openingYears, ['2026']);
  const rev = fx.call('reverse_entry', { entryId: first.entryId, idempotencyKey: 'ly-r1' });
  assert.deepEqual(fx.call('get_opening_balances', {}).openingYears, []);
  assert.equal(rev.ok, true, JSON.stringify(rev));
  const rev2 = fx.call('reverse_entry', { entryId: rev.reversalId, idempotencyKey: 'ly-r2' });
  assert.equal(rev2.ok, true, JSON.stringify(rev2));
  const read = fx.call('get_opening_balances', {});
  assert.deepEqual(read.openingYears, ['2026']);
  assert.equal(read.entryId, first.entryId, 'the revived position is the one that stands');
});

test('openingYears names the year a position stands in when the asked year has none (an adoption next year)', () => {
  const fx = fixture();
  const r = fx.call('set_opening_balances', { lines: balanced(fx), asOf: '2027-01-01', idempotencyKey: 'ny-1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const thisYear = fx.call('get_opening_balances', { year: '2026' });
  assert.equal(thisYear.source, 'none');
  assert.deepEqual(thisYear.openingYears, ['2027']);
  assert.equal(fx.call('get_opening_balances', { year: '2027' }).origin, 'direct');
  assert.equal(fx.call('get_opening_balances', { year: '2027' }).reversible, true, 'a direct position in an open year can be corrected by a storno');
});

// --- 6. §H-TENANT ---------------------------------------------------------------------------------

test('INVARIANT §H-TENANT: a neighbour\'s opening entry, accounts and years are invisible here', () => {
  const deps = freshDeps();
  const neighbour = fixture(deps, 'n-ws', 'Nachbar AG'); // minted FIRST, so an unfenced query would find it
  const mine = fixture(deps, 'm-ws', 'Muster Holz GmbH');
  const posted = neighbour.call('set_opening_balances', { lines: balanced(neighbour), asOf: AS_OF, idempotencyKey: 'ten-1' });
  assert.equal(posted.ok, true);

  const read = mine.call('get_opening_balances', { year: '2026' });
  assert.equal(read.source, 'none');
  assert.deepEqual(read.openingYears, []);
  assert.deepEqual(liveOpeningYears({ store: deps.store, workspaceId: mine.workspaceId }), []);

  // The neighbour's own account ids do not resolve here: naming one is unknown_account, never a post on theirs.
  const foreign = [{ account: neighbour.accId('1020'), debitMinor: 500 }, { account: '2800', creditMinor: 500 }];
  const before = rows(deps, mine.workspaceId);
  assert.equal(mine.call('preview_opening_balances', { lines: foreign, asOf: AS_OF }).error, 'unknown_account');
  assert.equal(mine.call('set_opening_balances', { lines: foreign, asOf: AS_OF, idempotencyKey: 'ten-2' }).error, 'unknown_account');
  assert.deepEqual(rows(deps, mine.workspaceId), before);
  // And my own set posts beside theirs: their entry does not count as mine.
  assert.equal(mine.call('set_opening_balances', { lines: balanced(mine), asOf: AS_OF, idempotencyKey: 'ten-3' }).ok, true);
  assert.equal(neighbour.call('get_opening_balances', { year: '2026' }).entryId, posted.entryId, 'theirs is untouched');
});

// --- 7. origin: a migrated position belongs to its migration -------------------------------------

test('origin: an opening entry the G09 migration committed reads origin=migration; a direct one reads direct', () => {
  const fx = fixture();
  const csv = 'account,balance\n1020,8000.00\n2800,-8000.00\n';
  const call = fx.call;
  const up = call('files_upload', { title: 'Saldenliste', filename: 'saldo.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: 'mg-up' });
  assert.equal(up.ok, true, JSON.stringify(up));
  const planId = call('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: 'mg-plan' }).planId;
  assert.equal(call('migration_discover_source', { fileIds: [up.file.id], planId }).ok, true);
  const scope = call('migration_set_scope', { planId, classes: [{ dataClass: 'opening_balances', include: true }], idempotencyKey: 'mg-scope' });
  const stepId = scope.steps[0].stepId;
  for (const [i, [scope, declaredMinor]] of [['1020', 800000], ['2800', -800000]].entries()) {
    const d = call('migration_declare_control_total', { planId, stepId, kind: 'trial_balance_matches_source', scope, declaredMinor, idempotencyKey: `mg-decl-${i}` });
    assert.equal(d.ok, true, JSON.stringify(d));
  }
  assert.equal(call('migration_trial_load_step', { planId, stepId, idempotencyKey: 'mg-trial' }).ok, true);
  const checked = call('migration_check_step', { planId, stepId, against: 'testmandant', idempotencyKey: 'mg-check' });
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const staged = call('migration_commit_step', { planId, stepId, idempotencyKey: 'mg-commit' });
  assert.equal(staged.staged, true, JSON.stringify(staged));
  grantRealBackup(fx.deps, planId);
  // D284: a migration step is approved by a person, never by the agent seat.
  assert.equal(getAction('migration_record_approval').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, planId, stepId, checkHash: staged.checkHash, idempotencyKey: 'mg-appr' }).ok, true);
  const committed = call('migration_commit_step', { planId, stepId, idempotencyKey: 'mg-commit' });
  assert.equal(committed.ok, true, JSON.stringify(committed));

  const read = call('get_opening_balances', { year: '2026' });
  assert.equal(read.source, 'entry');
  assert.equal(read.origin, 'migration');
  assert.equal(read.reversible, false, 'a migrated position is reversed by its migration, never by a raw storno from the page');
  assert.equal(read.entryId, committed.openingEntryId);
  // The step page offers no second opening entry beside it.
  assert.equal(call('preview_opening_balances', { lines: balanced(fx), asOf: AS_OF }).error, 'opening_balance_already_set');
});

// --- 8. the balance-list reader -------------------------------------------------------------------

test('read_opening_import_file: a signed Saldenliste (CSV) reads into rows the import preview balances', () => {
  const fx = fixture();
  const csv = "Konto;Bezeichnung;Saldo\n1020;Bank;12'500.00\n1100;Debitoren;3'400.00\n2800;Eigenkapital;-15'900.00\n;;\n";
  const before = rows(fx.deps, fx.workspaceId);
  const read = fx.call('read_opening_import_file', { contentBase64: Buffer.from(csv).toString('base64') });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.deepEqual(rows(fx.deps, fx.workspaceId), before, 'reading writes nothing');
  assert.deepEqual(read.suggestedMapping, { account: 'Konto', name: 'Bezeichnung', balance: 'Saldo' });
  assert.equal(read.rowCount, 3, 'a fully blank line is not a row');
  const preview = fx.call('preview_opening_import', { rows: read.rows, mapping: read.suggestedMapping });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.preview.balanced, true);
  assert.deepEqual(preview.preview.lines.find((l) => l.account === '2800'), { account: '2800', debitMinor: 0, creditMinor: 1590000 }, 'a negative Saldo is a credit');
});

test('read_opening_import_file: an XLSX balance list reads the same rows, and names its sheets', () => {
  const fx = fixture();
  const book = xlsxBook({
    sheets: [
      { name: 'Notiz', rows: [['nichts']] },
      { name: 'Saldenliste', rows: [['Konto', 'Bezeichnung', 'Soll', 'Haben'], ['1020', 'Bank', 2500.5, null], ['2800', 'Eigenkapital', null, 2500.5]] },
    ],
  });
  const first = fx.call('read_opening_import_file', { contentBase64: Buffer.from(book).toString('base64') });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.sheets, ['Notiz', 'Saldenliste']);
  const read = fx.call('read_opening_import_file', { contentBase64: Buffer.from(book).toString('base64'), sheet: 'Saldenliste' });
  assert.deepEqual(read.suggestedMapping, { account: 'Konto', name: 'Bezeichnung', debit: 'Soll', credit: 'Haben' });
  const preview = fx.call('preview_opening_import', { rows: read.rows, mapping: read.suggestedMapping });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.deepEqual(preview.preview.lines, [
    { account: '1020', debitMinor: 250050, creditMinor: 0 },
    { account: '2800', debitMinor: 0, creditMinor: 250050 },
  ]);
});

test('read_opening_import_file refuses what it cannot read, by name', () => {
  const fx = fixture();
  assert.equal(fx.call('read_opening_import_file', {}).error, 'invalid_input');
  assert.equal(fx.call('read_opening_import_file', { content: 'a', contentBase64: 'YQ==' }).error, 'invalid_input');
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  const legacy = fx.call('read_opening_import_file', { contentBase64: ole.toString('base64') });
  assert.equal(legacy.error, 'unreadable_file');
  assert.equal(legacy.code, 'xls_unsupported');
});

test('suggestOpeningMapping: a balance column wins over a debit/credit pair; nothing invented when absent', () => {
  assert.deepEqual(suggestOpeningMapping(['Kontonummer', 'Name', 'Soll', 'Haben', 'Saldo CHF']), { account: 'Kontonummer', name: 'Name', balance: 'Saldo CHF' });
  assert.deepEqual(suggestOpeningMapping(['account', 'debit', 'credit']), { account: 'account', debit: 'debit', credit: 'credit' });
  assert.deepEqual(suggestOpeningMapping(['A', 'B']), {});
});
