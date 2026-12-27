// @ts-nocheck
/**
 * D285 KR1 (US-A01.K28, row pt-line): the project on the journal line.
 *   setting        ledger.project_on_line defaults to off (today's behaviour): a line naming a project is feature_off.
 *   new lines      post_entry, save_draft and compose_entry carry `project`; get_entry answers it; reverse_entry mirrors it.
 *   refusals       a balance line is project_not_allowed; an unknown or another company's project is not_found.
 *   link run       project_line_link_preview (dry run) and project_line_link link EXISTING posted lines through the
 *                  insert-only journal_line_project table, one project per line or listed for a person.
 * The money-path invariants are asserted on ROWS: no journal_line row changes (append-only), a link row cannot be
 * updated or deleted, a second run inserts nothing and a replay answers the first result (idempotent), and another
 * company neither reads nor links nor is linked (§H-TENANT).
 * Fixtures are synthetic by construction: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(name = 'Projektlinie Beispiel GmbH', key = 'kr1-ws', shared = undefined) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const set = (k, value) => {
    const r = call('settings_set', { key: k, value, idempotencyKey: `set-${k}-${value}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  let n = 0;
  const project = (pname, extra = {}) => {
    n += 1;
    const c = call('create_contact', { partyRole: 'customer', name: `Bauherrin ${pname} AG`, idempotencyKey: `kr1-c-${n}` });
    assert.equal(c.ok, true, JSON.stringify(c));
    const p = call('project_create', { name: pname, contactId: c.contact.id, idempotencyKey: `kr1-p-${n}`, ...extra });
    assert.equal(p.ok, true, JSON.stringify(p));
    return p.project.id;
  };
  const vendor = () => {
    const v = call('create_contact', { partyRole: 'vendor', name: 'Muster Holz AG', idempotencyKey: 'kr1-v' });
    assert.equal(v.ok, true, JSON.stringify(v));
    return v.contact.id;
  };
  return { deps, db: deps.store.db, workspaceId, accId, call, set, project, vendor };
}

const second = (w) => world('Andere Firma AG', 'kr1-ws2', w.deps);

const post = (w, key, lines, extra = {}) => w.call('post_entry', { date: '2026-07-05', description: 'Testbuchung', source: 'manual', idempotencyKey: key, lines, ...extra });

const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/** Every journal_line row of the store, hashed in rowid order: the append-only witness. */
const linesHash = (db) =>
  createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM journal_line ORDER BY rowid').all())).digest('hex');

const linkRows = (db) => db.prepare('SELECT * FROM journal_line_project ORDER BY rowid').all();

const linesOf = (w, entryId) =>
  w.db
    .prepare(
      `SELECT l.id, a.number, l.debit_minor AS debit, l.credit_minor AS credit, l.project_id AS col
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.id = ? ORDER BY l.rowid`,
    )
    .all(w.workspaceId, entryId);

// ------------------------------------------------------------------------------------------------- the setting

test('KR1 setting: ledger.project_on_line defaults to off, and a line naming a project is then refused feature_off', () => {
  const w = world();
  const pid = w.project('Umbau');
  const got = ok(w.call('settings_get', { key: 'ledger.project_on_line' }), 'settings_get');
  assert.equal(got.value ?? got.setting?.value, 'off', JSON.stringify(got));
  const before = linesHash(w.db);
  const r = post(w, 'off-1', [
    { account: w.accId('6500'), debit: 10000, project: pid },
    { account: w.accId('1020'), credit: 10000 },
  ]);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'feature_off');
  assert.equal(linesHash(w.db), before, 'a refusal writes no line');
  const d = w.call('save_draft', { date: '2026-07-05', idempotencyKey: 'off-d', lines: [{ account: w.accId('6500'), debit: 100, project: pid }, { account: w.accId('1020'), credit: 100 }] });
  assert.equal(d.error, 'feature_off', 'a draft is held to the same rule');
  // Today's posting without a project is unchanged under the default.
  ok(post(w, 'off-2', [{ account: w.accId('6500'), debit: 10000 }, { account: w.accId('1020'), credit: 10000 }]));
});

// --------------------------------------------------------------------------------------------- the new lines

test('KR1 post_entry: on, the project is stored on the P&L line and get_entry answers it', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const pid = w.project('Umbau');
  const r = ok(post(w, 'on-1', [
    { account: w.accId('6500'), debit: 10000, project: pid },
    { account: w.accId('1020'), credit: 10000 },
  ]));
  const rows = linesOf(w, r.entryId);
  assert.deepEqual(rows.map((l) => [l.number, l.col]), [['6500', pid], ['1020', null]]);
  const e = ok(w.call('get_entry', { entryId: r.entryId }));
  const lines = e.entry?.lines ?? e.lines;
  assert.equal(lines.find((l) => l.debit === 10000).project, pid);
  assert.equal('project' in lines.find((l) => l.credit === 10000), false, 'a line without a project answers no project');
  // Replay: the same key posts nothing new.
  const n = w.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
  ok(post(w, 'on-1', [{ account: w.accId('6500'), debit: 10000, project: pid }, { account: w.accId('1020'), credit: 10000 }]));
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n, n, 'a replay adds no row');
});

test('KR1 refusals: a balance line is project_not_allowed; an unknown project is not_found; the shape is invalid_line', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const pid = w.project('Umbau');
  const before = linesHash(w.db);
  const bal = post(w, 'bal-1', [{ account: w.accId('6500'), debit: 100 }, { account: w.accId('1020'), credit: 100, project: pid }]);
  assert.equal(bal.error, 'project_not_allowed', JSON.stringify(bal));
  assert.equal(bal.accountNumber, '1020');
  const unk = post(w, 'unk-1', [{ account: w.accId('6500'), debit: 100, project: 'prj_gibt_es_nicht' }, { account: w.accId('1020'), credit: 100 }]);
  assert.equal(unk.error, 'not_found', JSON.stringify(unk));
  const empty = post(w, 'shape-1', [{ account: w.accId('6500'), debit: 100, project: '' }, { account: w.accId('1020'), credit: 100 }]);
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'invalid_line', JSON.stringify(empty));
  const draft = w.call('save_draft', { date: '2026-07-05', idempotencyKey: 'bal-d', lines: [{ account: w.accId('6500'), debit: 100 }, { account: w.accId('1020'), credit: 100, project: pid }] });
  assert.equal(draft.error, 'project_not_allowed');
  assert.equal(linesHash(w.db), before, 'no refusal writes a line');
});

test('KR1 closed project: a line may still name it (ruling KR1-R3, as bills and Spesen do today)', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const pid = w.project('Abgeschlossen');
  w.db.prepare("UPDATE project SET status = 'closed' WHERE id = ?").run(pid);
  ok(post(w, 'closed-1', [{ account: w.accId('6500'), debit: 100, project: pid }, { account: w.accId('1020'), credit: 100 }]));
});

test('KR1 save_draft keeps the project, and posting the draft carries it', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const pid = w.project('Umbau');
  const lines = [{ account: w.accId('6500'), debit: 2500, project: pid }, { account: w.accId('1020'), credit: 2500 }];
  const d = ok(w.call('save_draft', { date: '2026-07-05', idempotencyKey: 'dr-1', lines }));
  const id = d.entryId ?? d.entry?.id;
  assert.deepEqual(linesOf(w, id).map((l) => l.col), [pid, null]);
  // KR1-C4: post the draft (promotion by entryId) and read the POSTED entry back.
  const posted = ok(post(w, 'dr-1-post', lines, { entryId: id }), 'promote the draft');
  const status = w.db.prepare('SELECT status FROM journal_entry WHERE id = ?').get(posted.entryId).status;
  assert.equal(status, 'posted');
  assert.deepEqual(linesOf(w, posted.entryId).map((l) => l.col), [pid, null], 'the posted line stores the project');
  const e = ok(w.call('get_entry', { entryId: posted.entryId }));
  assert.equal((e.entry?.lines ?? e.lines).find((l) => l.project !== undefined)?.project, pid);
});

test('KR1 compose_entry: the intent project rides only the own-account line, never the Vorsteuer leg; posted verbatim it stores', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const pid = w.project('Umbau');
  const c = ok(w.call('compose_entry', {
    mode: 'expand',
    date: '2026-07-05',
    lines: [
      { account: w.accId('6500'), side: 'debit', amount: 10810, gross: true, taxCode: 'VST-M', project: pid },
      { account: w.accId('1020'), side: 'credit', amount: 10810, gross: true },
    ],
  }));
  assert.deepEqual(c.verdict, { ok: true }, JSON.stringify(c));
  const tagged = c.lines.filter((l) => l.project !== undefined);
  assert.equal(tagged.length, 1, JSON.stringify(c.lines));
  assert.equal(tagged[0].account, w.accId('6500'));
  assert.equal(tagged[0].project, pid);
  const r = ok(post(w, 'cmp-1', c.lines));
  const rows = linesOf(w, r.entryId);
  assert.deepEqual(rows.filter((l) => l.col !== null).map((l) => [l.number, l.col]), [['6500', pid]]);
  const back = ok(w.call('compose_entry', { mode: 'decompose', entryId: r.entryId }));
  assert.equal(back.roundTrips, true, JSON.stringify(back));
  assert.equal(back.lines.find((l) => l.account === w.accId('6500')).project, pid, 'decompose reads the project back');
  // An intent project with no own-account line to sit on is refused, never dropped.
  const off = world('Aus GmbH', 'kr1-ws-off', w.deps);
  const offAnswer = off.call('compose_entry', { mode: 'expand', date: '2026-07-05', lines: [{ account: off.accId('6500'), side: 'debit', amount: 100, gross: true, project: pid }, { account: off.accId('1020'), side: 'credit', amount: 100, gross: true }] });
  assert.equal(JSON.stringify(offAnswer).includes('feature_off') || JSON.stringify(offAnswer).includes('not_found'), true, 'another company, setting off: never a silent pass');
});

test('KR1 reverse_entry mirrors the project of each line, also after the setting is switched off', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const pid = w.project('Umbau');
  const r = ok(post(w, 'rv-1', [{ account: w.accId('6500'), debit: 4000, project: pid }, { account: w.accId('1020'), credit: 4000 }]));
  w.set('ledger.project_on_line', 'off');
  const rev = ok(w.call('reverse_entry', { entryId: r.entryId, idempotencyKey: 'rv-r' }));
  const revId = rev.reversalId;
  const rows = linesOf(w, revId);
  assert.deepEqual(rows.map((l) => [l.number, l.credit, l.col]), [['6500', 4000, pid], ['1020', 0, null]]);
  const net = w.db
    .prepare('SELECT SUM(debit_minor - credit_minor) AS net FROM journal_line WHERE project_id = ?')
    .get(pid).net;
  assert.equal(net, 0, 'the entry and its reversal net to zero on the project');
});

// ----------------------------------------------------------------------------------------------- the link run

/** A bill naming the project on its head, and one whose two lines on the same account name two projects. */
function seedBills(w) {
  const vendorId = w.vendor();
  const a = w.project('Ladenbau');
  const b = w.project('Praxis');
  const head = ok(w.call('record_expense', {
    vendorId, billDate: '2026-07-01', amountMinor: 50000, amountIsGross: false, taxCode: 'none',
    expenseAccountId: w.accId('6500'), projectId: a, vendorReference: 'KR1-HEAD', idempotencyKey: 'bill-head',
  }), 'head bill');
  const two = ok(w.call('record_expense', {
    vendorId, billDate: '2026-07-02', vendorReference: 'KR1-TWO', idempotencyKey: 'bill-two',
    lines: [
      { text: 'Holz', amountMinor: 30000, taxCode: 'none', accountId: w.accId('6500'), projectId: a },
      { text: 'Lack', amountMinor: 20000, taxCode: 'none', accountId: w.accId('6500'), projectId: b },
    ],
  }), 'two-project bill');
  return { a, b, head, two };
}

const entryOfBill = (w, billId) => w.db.prepare('SELECT entry_id FROM vendor_bill WHERE id = ?').get(billId).entry_id;

test('KR1 link preview writes nothing; the run links exactly what it named, lists the ambiguous line, and touches no journal line', () => {
  const w = world();
  const { a, head, two } = seedBills(w);
  const before = linesHash(w.db);
  const p = ok(w.call('project_line_link_preview', {}), 'preview');
  assert.equal(p.dryRun, true);
  assert.equal(linkRows(w.db).length, 0, 'the dry run inserts no link');
  assert.equal(linesHash(w.db), before);
  assert.ok(p.linkCount >= 1, JSON.stringify(p));
  const twoEntry = entryOfBill(w, two.vendorBillId);
  const listed = p.listed.filter((l) => l.entryId === twoEntry);
  // The bill posts its two lines as two 6500 lines; each side part names every 6500 line of the entry, so each line has
  // two candidate projects: both are listed for a person, neither is linked.
  assert.equal(listed.length, 2, 'two projects on the same account: listed, never linked');
  assert.equal(listed.every((l) => l.candidates.length === 2), true, JSON.stringify(listed));

  const run = ok(w.call('project_line_link', { idempotencyKey: 'link-1' }), 'run');
  assert.equal(run.inserted, p.linkCount, 'the run inserts what the dry run named');
  assert.equal(linesHash(w.db), before, 'APPEND-ONLY: no journal_line row changed');
  const rows = linkRows(w.db);
  assert.equal(rows.length, run.inserted);
  const headEntry = entryOfBill(w, head.vendorBillId);
  const headLine = linesOf(w, headEntry).find((l) => l.number === '6500');
  const link = rows.find((r) => r.line_id === headLine.id);
  assert.equal(link.project_id, a);
  assert.equal(link.source, 'vendor_bill');
  assert.equal(link.workspace_id, w.workspaceId);
  assert.equal(rows.some((r) => linesOf(w, twoEntry).some((l) => l.id === r.line_id)), false, 'the listed line is not linked');
  // get_entry reads the linked project through the same reader.
  const e = ok(w.call('get_entry', { entryId: headEntry }));
  assert.equal((e.entry?.lines ?? e.lines).find((l) => l.project !== undefined)?.project, a);
});

test('KR1-C2 compose_entry decompose reads a linked line\'s project through the reader, as get_entry does', () => {
  const w = world();
  const vendorId = w.vendor();
  const pid = w.project('Altlinie');
  const bill = ok(w.call('record_expense', {
    vendorId, billDate: '2026-07-01', amountMinor: 10000, amountIsGross: false, taxCode: 'none',
    expenseAccountId: w.accId('6500'), projectId: pid, vendorReference: 'KR1-C2', idempotencyKey: 'bill-c2',
  }));
  const entryId = entryOfBill(w, bill.vendorBillId);
  const before = ok(w.call('compose_entry', { mode: 'decompose', entryId }));
  assert.equal(before.lines.find((l) => l.account === w.accId('6500')).project ?? null, null, 'not linked yet: no project');
  ok(w.call('project_line_link', { idempotencyKey: 'link-c2' }));
  assert.equal(linesOf(w, entryId).find((l) => l.number === '6500').col, null, 'the column stays empty (the link carries it)');
  const e = ok(w.call('get_entry', { entryId }));
  assert.equal((e.entry?.lines ?? e.lines).find((l) => l.project !== undefined)?.project, pid);
  const back = ok(w.call('compose_entry', { mode: 'decompose', entryId }));
  assert.equal(back.lines.find((l) => l.account === w.accId('6500')).project, pid, 'decompose answers the linked project');
  assert.equal(back.roundTrips, true);
});

test('KR1 link IDEMPOTENT on rows: a replay answers the first result, a second run inserts 0', () => {
  const w = world();
  seedBills(w);
  const first = ok(w.call('project_line_link', { idempotencyKey: 'link-1' }));
  const rows1 = linkRows(w.db);
  const replay = ok(w.call('project_line_link', { idempotencyKey: 'link-1' }));
  assert.deepEqual(replay, first, 'the replay answers the first result');
  const again = ok(w.call('project_line_link', { idempotencyKey: 'link-2' }));
  assert.equal(again.inserted, 0, 'a second run over the same books inserts nothing');
  assert.ok(again.alreadyCarried >= first.inserted);
  assert.deepEqual(linkRows(w.db), rows1, 'no link row added or changed');
  const p = ok(w.call('project_line_link_preview', {}));
  assert.equal(p.linkCount, 0);
});

test('KR1-C3 the link run names every line it linked: the link row records the actor, and one audit row per link is keyed by the line', () => {
  const w = world();
  seedBills(w);
  const auditOf = () =>
    w.db.prepare("SELECT entity_id, action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'journal_line_project' ORDER BY rowid").all(w.workspaceId);
  assert.equal(auditOf().length, 0);
  const run = ok(w.call('project_line_link', { idempotencyKey: 'link-c3' }));
  assert.ok(run.inserted >= 1);
  const rows = linkRows(w.db);
  assert.equal(rows.length, run.inserted);
  const actor = rows[0].actor;
  assert.ok(typeof actor === 'string' && actor.length > 0, 'the link row records who ran the link');
  assert.equal(rows.every((r) => r.actor === actor), true);
  const audit = auditOf();
  assert.equal(audit.length, run.inserted, 'one audit row per link');
  assert.deepEqual(audit.map((a) => a.entity_id).sort(), rows.map((r) => r.line_id).sort(), 'each audit row names the line it linked');
  assert.equal(audit.every((a) => a.action === 'create' && a.actor === actor && a.at === rows[0].created_at), true);
  assert.equal(ok(w.call('get_audit_log', {})).chainVerified, true, 'the hash chain holds');
  ok(w.call('project_line_link', { idempotencyKey: 'link-c3b' }));
  assert.equal(auditOf().length, run.inserted, 'a second run links nothing and audits nothing');
});

test('KR1 link APPEND-ONLY: a link row can be neither updated nor deleted; a posted line still refuses its project being edited', () => {
  const w = world();
  const { b } = seedBills(w);
  ok(w.call('project_line_link', { idempotencyKey: 'link-1' }));
  const row = linkRows(w.db)[0];
  assert.ok(row, 'a link exists');
  assert.throws(() => w.db.prepare('UPDATE journal_line_project SET project_id = ? WHERE line_id = ?').run(b, row.line_id), /journal_line_project_immutable/);
  assert.throws(() => w.db.prepare('DELETE FROM journal_line_project WHERE line_id = ?').run(row.line_id), /journal_line_project_immutable/);
  assert.throws(() => w.db.prepare('INSERT INTO journal_line_project (workspace_id, line_id, project_id, source, created_at, actor) VALUES (?, ?, ?, ?, ?, ?)').run(row.workspace_id, row.line_id, b, 'vendor_bill', 'x', 'test'), /UNIQUE|PRIMARY/);
  assert.throws(() => w.db.prepare('UPDATE journal_line SET project_id = ? WHERE id = ?').run(b, row.line_id), /./, 'a posted line is frozen');
});

test('KR1 link: a voided bill and its reversal both follow the project and net to zero on it (source reversal)', () => {
  const w = world();
  const vendorId = w.vendor();
  const pid = w.project('Storno');
  const bill = ok(w.call('record_expense', {
    vendorId, billDate: '2026-07-01', amountMinor: 12000, amountIsGross: false, taxCode: 'none',
    expenseAccountId: w.accId('6500'), projectId: pid, vendorReference: 'KR1-VOID', idempotencyKey: 'bill-v',
  }));
  ok(w.call('void_vendor_bill', { vendorBillId: bill.vendorBillId, reason: 'Doppelt erfasst', idempotencyKey: 'void-v' }), 'void');
  const run = ok(w.call('project_line_link', { idempotencyKey: 'link-v' }));
  const rev = run.sources.find((s) => s.source === 'reversal');
  assert.equal(rev.lines, 1, JSON.stringify(run.sources));
  const net = w.db
    .prepare(
      `SELECT SUM(l.debit_minor - l.credit_minor) AS net, COUNT(*) AS n FROM journal_line_project p JOIN journal_line l ON l.id = p.line_id
        WHERE p.workspace_id = ? AND p.project_id = ?`,
    )
    .get(w.workspaceId, pid);
  assert.equal(net.n, 2);
  assert.equal(net.net, 0, 'the bill and its Storno net to zero on the project');
});

test('KR1 link: a wage journal line tagged with a project (payroll.line_project) is linked through its line position', () => {
  const w = world();
  w.set('payroll.line_project', 'on');
  const pid = w.project('Lohnprojekt', { code: 'P-100' });
  const posted = ok(w.call('wage_journal_post', {
    entryDate: '2026-07-25', confirm: true, idempotencyKey: 'wj-1',
    lines: [
      { accountNumber: '5000', debitMinor: 500000, description: 'Bruttolohn', project: 'P-100' },
      { accountNumber: '5700', debitMinor: 50000, description: 'AG-Beitraege' },
      { accountNumber: '2260', creditMinor: 550000, description: 'Nettolohn' },
    ],
  }), 'wage post');
  const run = ok(w.call('project_line_link', { idempotencyKey: 'link-w' }));
  assert.equal(run.sources.find((s) => s.source === 'wage_line').lines, 1, JSON.stringify(run.sources));
  const entryId = w.db.prepare('SELECT posted_entry_id FROM wage_journal_posts WHERE id = ?').get(posted.wageJournalPostId).posted_entry_id;
  const line5000 = linesOf(w, entryId).find((l) => l.number === '5000');
  assert.equal(linkRows(w.db).find((r) => r.line_id === line5000.id)?.project_id, pid);
});

test('KR1 link: a line that already carries a project in its column is skipped, never linked a second time', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const pid = w.project('Spalte');
  const r = ok(post(w, 'col-1', [{ account: w.accId('6500'), debit: 700, project: pid }, { account: w.accId('1020'), credit: 700 }]));
  ok(w.call('reverse_entry', { entryId: r.entryId, idempotencyKey: 'col-r' }));
  const run = ok(w.call('project_line_link', { idempotencyKey: 'link-c' }));
  assert.equal(run.inserted, 0, JSON.stringify(run));
  assert.equal(linkRows(w.db).length, 0);
});

// ------------------------------------------------------------------------------------------------- §H-TENANT

test('KR1 §H-TENANT: another company\'s project is not_found on post_entry and save_draft', () => {
  const w = world();
  const foreign = w.project('Fremd');
  const o = second(w);
  o.set('ledger.project_on_line', 'on');
  const before = linesHash(w.db);
  const r = post(o, 't-1', [{ account: o.accId('6500'), debit: 100, project: foreign }, { account: o.accId('1020'), credit: 100 }]);
  assert.equal(r.error, 'not_found', JSON.stringify(r));
  const d = o.call('save_draft', { date: '2026-07-05', idempotencyKey: 't-d', lines: [{ account: o.accId('6500'), debit: 100, project: foreign }, { account: o.accId('1020'), credit: 100 }] });
  assert.equal(d.error, 'not_found', JSON.stringify(d));
  assert.equal(linesHash(w.db), before);
});

test('KR1 §H-TENANT: the link run of one company never links, lists or counts the other company\'s lines', () => {
  const w = world();
  seedBills(w);
  const o = second(w);
  const op = o.project('Andere');
  const ob = ok(o.call('record_expense', {
    vendorId: o.vendor(), billDate: '2026-07-03', amountMinor: 9000, amountIsGross: false, taxCode: 'none',
    expenseAccountId: o.accId('6500'), projectId: op, vendorReference: 'KR1-O', idempotencyKey: 'bill-o',
  }));
  const oEntry = entryOfBill(o, ob.vendorBillId);
  const oLines = new Set(linesOf(o, oEntry).map((l) => l.id));
  const wPreview = ok(w.call('project_line_link_preview', {}));
  assert.equal(wPreview.listed.some((l) => oLines.has(l.lineId)), false);
  const wRun = ok(w.call('project_line_link', { idempotencyKey: 'link-w1' }));
  const afterW = linkRows(w.db);
  assert.equal(afterW.length, wRun.inserted);
  assert.equal(afterW.every((r) => r.workspace_id === w.workspaceId), true);
  assert.equal(afterW.some((r) => oLines.has(r.line_id)), false, 'no link onto the other company\'s line');
  const oPreview = ok(o.call('project_line_link_preview', {}));
  assert.equal(oPreview.linkCount, 1, 'the other company sees only its own bill');
  const oRun = ok(o.call('project_line_link', { idempotencyKey: 'link-w1' }), 'same key, other company: its own run');
  assert.equal(oRun.inserted, 1);
  const oRows = linkRows(w.db).filter((r) => r.workspace_id === o.workspaceId);
  assert.equal(oRows.length, 1);
  assert.equal(oLines.has(oRows[0].line_id), true);
});

test('KR1 §H-TENANT: a link row filed under another company is never read for this company\'s line, and get_entry of another company\'s entry is not_found', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const r = ok(post(w, 'h-1', [{ account: w.accId('6500'), debit: 300 }, { account: w.accId('1020'), credit: 300 }]));
  const o = second(w);
  const op = o.project('Fremdlink');
  const line = linesOf(w, r.entryId).find((l) => l.number === '6500');
  // A forged row: the other company's id on this company's line.
  w.db.prepare('INSERT INTO journal_line_project (workspace_id, line_id, project_id, source, created_at, actor) VALUES (?, ?, ?, ?, ?, ?)').run(o.workspaceId, line.id, op, 'vendor_bill', 'x', 'test');
  const e = ok(w.call('get_entry', { entryId: r.entryId }));
  assert.equal((e.entry?.lines ?? e.lines).some((l) => l.project !== undefined), false, 'the forged link is not this company\'s');
  const foreign = o.call('get_entry', { entryId: r.entryId });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error, 'not_found');
  // The reversal mirrors no project it cannot read.
  const rev = ok(w.call('reverse_entry', { entryId: r.entryId, idempotencyKey: 'h-r' }));
  assert.equal(linesOf(w, rev.reversalId).some((l) => l.col !== null), false);
});
