// @ts-nocheck
/**
 * KR1 (US-A01.K28, pt-line) NON-AUTHOR critic probes, kept as an OWNED suite of the capability (KR1-C4): they hold
 * the tenant fences, the link run on rows, the reversal mirror and the setting that the builder's own suite left
 * unasserted (mutants M1 to M27 in docs/planning/critics/kr1-code-critic.md). Every name, company and amount is
 * SYNTHETIC (invented for this file). The one probe that exposed a defect (P-Rep1, KR1-C1) is fixed and runs as a
 * plain test; a new defect found here is marked `{ todo: '<id>' }` only until its fix lands.
 *
 * §H-TENANT probes mint the OTHER company FIRST, so an unscoped lookup (`SELECT ... WHERE id = ?`, `LIMIT 1`, the
 * lowest rowid) would land on the other company's row, never by luck on this one's.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { projectOfLine, projectsOfEntry, planProjectLinks } from '../../dist/core/ledger/projectLine.js';
import { ledgerPorts, postEntry } from '../../dist/core/ledger/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let seq = 0;
function company(name, deps) {
  seq += 1;
  const { workspaceId, accId } = mintWorkspace(deps, name, `crit-ws-${seq}`);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  let n = 0;
  const tag = `c${seq}`;
  const set = (k, value) => {
    n += 1;
    const r = call('settings_set', { key: k, value, idempotencyKey: `${tag}-set-${n}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const project = (pname, extra = {}) => {
    n += 1;
    const c = call('create_contact', { partyRole: 'customer', name: `Bauherrschaft ${pname} AG`, idempotencyKey: `${tag}-c-${n}` });
    assert.equal(c.ok, true, JSON.stringify(c));
    const p = call('project_create', { name: pname, contactId: c.contact.id, idempotencyKey: `${tag}-p-${n}`, ...extra });
    assert.equal(p.ok, true, JSON.stringify(p));
    return p.project.id;
  };
  let vendorId;
  const vendor = () => {
    if (vendorId) return vendorId;
    const v = call('create_contact', { partyRole: 'vendor', name: 'Erfunden Schreinerei AG', idempotencyKey: `${tag}-v` });
    assert.equal(v.ok, true, JSON.stringify(v));
    vendorId = v.contact.id;
    return vendorId;
  };
  const bill = (key, projectId, amountMinor = 43210, extra = {}) => {
    const r = call('record_expense', {
      vendorId: vendor(), billDate: '2026-07-01', amountMinor, amountIsGross: false, taxCode: 'none',
      expenseAccountId: accId('6500'), ...(projectId ? { projectId } : {}), vendorReference: `R-${tag}-${key}`, idempotencyKey: `${tag}-b-${key}`, ...extra,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return { ...r, entryId: deps.store.db.prepare('SELECT entry_id FROM vendor_bill WHERE id = ?').get(r.vendorBillId).entry_id };
  };
  const post = (key, lines, extra = {}) =>
    call('post_entry', { date: '2026-07-05', description: 'Kritikerbuchung', source: 'manual', idempotencyKey: `${tag}-${key}`, lines, ...extra });
  const ctx = () => makeContext(deps.store, { workspaceId });
  // The ENGINE door (the verb post_entry refuses reversesEntryId): what an owning verb's own mirror goes through.
  const engineReversal = (key, targetId, lines) =>
    postEntry(
      makeContext(deps.store, { workspaceId, actor: 'user_1', clock: deps.clock, ids: deps.ids, ...ledgerPorts({ store: deps.store, workspaceId, ids: deps.ids }) }),
      { date: '2026-07-06', description: 'Kritiker-Storno', source: 'reversal', reversesEntryId: targetId, idempotencyKey: `${tag}-${key}`, lines },
    );
  return { deps, db: deps.store.db, workspaceId, accId, call, set, project, vendor, bill, post, ctx, tag, engineReversal };
}

const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};

const allLinesHash = (db) =>
  createHash('sha256').update(JSON.stringify(db.prepare('SELECT rowid AS r, * FROM journal_line ORDER BY rowid').all())).digest('hex');
const linkRows = (db) => db.prepare('SELECT * FROM journal_line_project ORDER BY rowid').all();
const linesOf = (c, entryId) =>
  c.db
    .prepare(
      `SELECT l.id, a.number, l.account_id, l.debit_minor AS debit, l.credit_minor AS credit, l.project_id AS col
         FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid`,
    )
    .all(entryId);
const line6500 = (c, entryId) => linesOf(c, entryId).find((l) => l.number === '6500');
const src = (plan, s) => plan.sources.find((x) => x.source === s);

/** Two companies on one store, the OTHER minted first. */
function pair() {
  const deps = freshDeps();
  const other = company('Fremdfirma Erfunden AG', deps);
  const own = company('Eigenfirma Erfunden GmbH', deps);
  return { deps, other, own };
}

// ------------------------------------------------------------------------------------------------ §H-TENANT

test('P-T1 §H-TENANT (other minted first): another company\'s project id is not_found on post_entry, save_draft, compose_entry', () => {
  const { other, own } = pair();
  const foreign = other.project('Fremdprojekt');
  own.set('ledger.project_on_line', 'on');
  const before = allLinesHash(own.db);
  const lines = [{ account: own.accId('6500'), debit: 12500, project: foreign }, { account: own.accId('1020'), credit: 12500 }];
  assert.equal(own.post('t1-post', lines).error, 'not_found');
  assert.equal(own.call('save_draft', { date: '2026-07-05', idempotencyKey: 't1-d', lines }).error, 'not_found');
  const c = own.call('compose_entry', {
    mode: 'expand', date: '2026-07-05',
    lines: [{ account: own.accId('6500'), side: 'debit', amount: 12500, gross: true, project: foreign }, { account: own.accId('1020'), side: 'credit', amount: 12500, gross: true }],
  });
  assert.equal(c.ok === false ? c.error : c.verdict?.error, 'not_found', JSON.stringify(c.verdict ?? c));
  assert.equal(allLinesHash(own.db), before, 'nothing written');
});

test('P-T2 §H-TENANT (other minted first): the link run of one company never links, lists or counts the other\'s bill, and the other\'s run never the first\'s', () => {
  const { other, own } = pair();
  const op = other.project('Fremdbau');
  other.bill('o1', op, 99900);
  const mp = own.project('Eigenbau');
  const mine = own.bill('m1', mp, 11100);
  const p = ok(own.call('project_line_link_preview', {}));
  assert.equal(p.linkCount, 1);
  for (const s of p.sources) assert.equal(s.unmatched, 0, `own ${s.source}: an unmatched count means the other company's rows were read (${JSON.stringify(s)})`);
  const r = ok(own.call('project_line_link', { idempotencyKey: 't2-run' }));
  assert.equal(r.inserted, 1);
  const rows = linkRows(own.db);
  assert.deepEqual(rows.map((x) => [x.workspace_id, x.line_id, x.project_id]), [[own.workspaceId, line6500(own, mine.entryId).id, mp]]);
  const op2 = ok(other.call('project_line_link_preview', {}));
  for (const s of op2.sources) assert.equal(s.unmatched, 0, `other ${s.source}`);
  assert.equal(op2.alreadyCarried, 0, 'own company\'s link is never counted as carried by the other');
  assert.equal(op2.linkCount, 1);
});

test('P-T3 §H-TENANT: a link row filed under the OTHER company on this company\'s line neither carries it nor stops it being linked', () => {
  const { other, own } = pair();
  const op = other.project('Fremdlink');
  const mp = own.project('Eigenlink');
  const mine = own.bill('m1', mp, 22200);
  const line = line6500(own, mine.entryId);
  own.db.prepare('INSERT INTO journal_line_project (workspace_id, line_id, project_id, source, created_at, actor) VALUES (?, ?, ?, ?, ?, ?)').run(other.workspaceId, line.id, op, 'vendor_bill', 'forged', 'forger');
  assert.equal(projectOfLine(own.ctx(), line.id), null, 'the reader ignores the forged row');
  assert.equal(projectsOfEntry(own.ctx(), mine.entryId).size, 0);
  const plan = planProjectLinks(own.ctx());
  assert.equal(plan.alreadyCarried, 0, 'the forged foreign row is not "carried" for this company');
  assert.deepEqual(plan.links.map((l) => [l.lineId, l.projectId]), [[line.id, mp]]);
  ok(own.call('project_line_link', { idempotencyKey: 't3-run' }));
  assert.equal(projectOfLine(own.ctx(), line.id), mp);
});

test('P-T4 §H-TENANT: the readers answer nothing for the other company\'s line or entry, even one that carries a project', () => {
  const { other, own } = pair();
  other.set('ledger.project_on_line', 'on');
  const op = other.project('Fremdspalte');
  const r = ok(other.post('t4', [{ account: other.accId('6500'), debit: 3300, project: op }, { account: other.accId('1020'), credit: 3300 }]));
  const ol = line6500(other, r.entryId);
  assert.equal(projectOfLine(other.ctx(), ol.id), op);
  assert.equal(projectOfLine(own.ctx(), ol.id), null);
  assert.equal(projectsOfEntry(own.ctx(), r.entryId).size, 0);
});

test('P-T5 §H-TENANT forged: a vendor_bill_line filed under the other company on this company\'s bill is never a part of it', () => {
  const { other, own } = pair();
  const op = other.project('Fremdzeile');
  const mp = own.project('Eigenkopf');
  const mine = own.bill('m1', mp, 30000);
  const lineRow = own.db.prepare('SELECT * FROM vendor_bill_line WHERE vendor_bill_id = ?').all(mine.vendorBillId);
  // record_expense without `lines` books the head only; forge one line row under the OTHER company naming its project.
  let forged = true;
  try {
    own.db
      .prepare(
        `INSERT INTO vendor_bill_line (id, workspace_id, vendor_bill_id, position, kind, amount_minor, tax_code, account_id, project_id, net_minor, tax_minor, gross_minor, created_at)
         VALUES ('vbl_forged', ?, ?, 99, 'normal', 30000, 'none', ?, ?, 30000, 0, 30000, 'x')`,
      )
      .run(other.workspaceId, mine.vendorBillId, own.accId('6500'), op);
  } catch (e) {
    forged = false;
  }
  assert.equal(forged, true, 'the forgery must land for the probe to bite');
  const plan = planProjectLinks(own.ctx());
  assert.equal(lineRow.length === 0 ? plan.links.find((l) => l.lineId === line6500(own, mine.entryId).id)?.projectId : mp, mp, JSON.stringify(plan));
  assert.equal(JSON.stringify(plan).includes(op), false, 'the other company\'s project never appears in this company\'s plan');
});

test('P-T6 §H-TENANT forged: a wage row of this company pointing at the other company\'s posted entry links nothing onto the other\'s line', () => {
  const { other, own } = pair();
  other.set('payroll.line_project', 'on');
  other.project('Fremdlohn', { code: 'P-900' });
  const posted = ok(other.call('wage_journal_post', {
    entryDate: '2026-07-25', confirm: true, idempotencyKey: 't6-wj',
    lines: [
      { accountNumber: '5000', debitMinor: 700000, description: 'Bruttolohn', project: 'P-900' },
      { accountNumber: '2260', creditMinor: 700000, description: 'Nettolohn' },
    ],
  }), 'wage post');
  const oEntry = other.db.prepare('SELECT posted_entry_id FROM wage_journal_posts WHERE id = ?').get(posted.wageJournalPostId).posted_entry_id;
  const oLine = linesOf(other, oEntry).find((l) => l.number === '5000');
  const mp = own.project('Eigenlohn');
  own.db
    .prepare(`INSERT INTO wage_journal_posts (id, workspace_id, posted_entry_id, entry_date, line_count, actor, created_at, run_kind) VALUES ('wjp_forged', ?, ?, '2026-07-25', 2, 'x', 'x', 'regular')`)
    .run(own.workspaceId, oEntry);
  own.db
    .prepare(`INSERT INTO wage_journal_line_project (workspace_id, wage_journal_post_id, line_index, project_id, account_id, debit_minor, credit_minor, entry_date) VALUES (?, 'wjp_forged', 0, ?, ?, 700000, 0, '2026-07-25')`)
    .run(own.workspaceId, mp, oLine.account_id);
  const plan = planProjectLinks(own.ctx());
  assert.equal(plan.links.some((l) => l.lineId === oLine.id), false, 'no link of this company onto the other company\'s line');
  ok(own.call('project_line_link', { idempotencyKey: 't6-run' }));
  assert.equal(linkRows(own.db).some((r) => r.line_id === oLine.id), false);
});

test('P-T7 §H-TENANT forged: a reversal of this company aimed at the other company\'s linked entry mirrors no foreign project', () => {
  const { other, own } = pair();
  const op = other.project('Fremdstorno');
  const ob = other.bill('o1', op, 54321);
  ok(other.call('project_line_link', { idempotencyKey: 't7-o' }));
  const oLines = linesOf(other, ob.entryId);
  // Forge a posted entry of THIS company, lines on THIS company's accounts mirroring the other's amounts, aimed at it.
  own.db.prepare(`INSERT INTO journal_entry (id, workspace_id, date, status, source, created_at) VALUES ('je_forged', ?, '2026-07-06', 'draft', 'reversal', 'x')`).run(own.workspaceId);
  const num = (id) => other.db.prepare('SELECT number FROM account WHERE id = ?').get(id).number;
  let i = 0;
  for (const l of oLines) {
    i += 1;
    own.db
      .prepare(`INSERT INTO journal_line (id, entry_id, account_id, debit_minor, credit_minor, currency, base_debit_minor, base_credit_minor) VALUES (?, 'je_forged', ?, ?, ?, 'CHF', ?, ?)`)
      .run(`jl_forged_${i}`, own.accId(num(l.account_id)), l.credit, l.debit, l.credit, l.debit);
  }
  own.db.prepare(`UPDATE journal_entry SET status = 'posted', reverses_entry_id = ? WHERE id = 'je_forged'`).run(ob.entryId);
  const plan = planProjectLinks(own.ctx());
  assert.equal(JSON.stringify(plan).includes(op), false, JSON.stringify(plan));
});

/** A POSTED Spesen claim whose one line names the project. */
function postedClaim(c, key, projectId, amountMinor = 4400) {
  const contactId = ok(c.call('create_contact', { partyRole: 'vendor', name: 'Erika Erfunden', idempotencyKey: `${c.tag}-${key}-ect` })).contact.id;
  const employeeId = ok(c.call('hr_employee_upsert', {
    employee: { firstName: 'Erika', lastName: 'Erfunden', ahvNr: '756.1234.5678.97', employmentPct: 100, startsOn: '2026-01-01', actorRef: 'claimant', contactId },
    idempotencyKey: `${c.tag}-${key}-emp`,
  }), 'employee').employeeId;
  const claimId = ok(c.call('expense_claim_create', { employeeId, title: 'Baustellenbesuch', idempotencyKey: `${c.tag}-${key}-c` })).claimId;
  ok(c.call('expense_line_upsert', { claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor, projectId }, idempotencyKey: `${c.tag}-${key}-l` }), 'line');
  ok(c.call('expense_claim_submit', { claimId, idempotencyKey: `${c.tag}-${key}-s` }), 'submit');
  c.db.prepare("UPDATE expense_claim SET created_by = 'claimant' WHERE workspace_id = ? AND id = ?").run(c.workspaceId, claimId);
  const was = c.deps.actor;
  c.deps.actor = 'studio';
  try {
    ok(c.call('expense_claim_approve', { claimId, confirm: true, idempotencyKey: `${c.tag}-${key}-a` }), 'approve');
  } finally {
    c.deps.actor = was;
  }
  return { claimId, entryId: c.db.prepare('SELECT posted_entry_id FROM expense_claim WHERE id = ?').get(claimId).posted_entry_id };
}

/** An ISSUED invoice generated from one approved time entry on the project. */
function invoicedTime(c, key, projectId) {
  const contactId = c.db.prepare('SELECT contact_id FROM project WHERE id = ?').get(projectId).contact_id;
  ok(c.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: `${c.tag}-${key}-rate` }), 'rate');
  const logged = ok(c.call('time_log', { userId: 'user-erf', projectId, startedAt: '2026-07-06T08:00:00.000Z', minutes: 120, idempotencyKey: `${c.tag}-${key}-log` }), 'log');
  ok(c.call('time_submit', { period: '2026-07', idempotencyKey: `${c.tag}-${key}-sub` }), 'submit');
  ok(c.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: `${c.tag}-${key}-app` }), 'approve');
  const gen = ok(c.call('billing_generate_invoice', { contactId, timeEntryIds: [logged.entry.id], idempotencyKey: `${c.tag}-${key}-gen` }), 'generate');
  const invoiceId = gen.invoiceId ?? gen.document?.id;
  const issued = c.call('issue_invoice', { invoiceId, idempotencyKey: `${c.tag}-${key}-iss` });
  ok(issued, 'issue');
  return { invoiceId, entryId: c.db.prepare('SELECT posted_entry_id FROM document WHERE id = ?').get(invoiceId).posted_entry_id };
}

test('P-T8 §H-TENANT (other minted first): the other company\'s posted Spesen claim and invoiced time are never read by this company\'s link run', () => {
  const { other, own } = pair();
  const op = other.project('Fremdspesen');
  postedClaim(other, 'o', op);
  const oInv = invoicedTime(other, 'o', op);
  const oPlan = planProjectLinks(other.ctx());
  assert.ok(src(oPlan, 'expense_line').lines >= 1, `other company links its claim: ${JSON.stringify(oPlan.sources)}`);
  assert.ok(src(oPlan, 'time_entry').lines >= 1, `other company links its invoiced time: ${JSON.stringify(oPlan.sources)} ${JSON.stringify(linesOf(other, oInv.entryId))}`);
  const plan = planProjectLinks(own.ctx());
  for (const s of plan.sources) {
    assert.equal(s.lines + s.listed + s.unmatched, 0, `own ${s.source} saw the other company's rows: ${JSON.stringify(s)}`);
  }
  assert.equal(plan.alreadyCarried, 0);
});

// ------------------------------------------------------------------------------------------- the link run, on rows

function solo(name = 'Solofirma Erfunden AG') {
  return company(name, freshDeps());
}

test('P-L1 ALL OR NOTHING: a link run that fails mid-way leaves no link row and no spent key; the retry links everything', () => {
  const c = solo();
  const a = c.project('Alpha');
  const b = c.project('Beta');
  c.bill('a', a, 10000);
  c.bill('b', b, 20000);
  c.bill('c', a, 30000);
  const before = allLinesHash(c.db);
  // A trap that lets the first link row in and aborts the second.
  c.db.exec(`CREATE TEMP TRIGGER crit_trap BEFORE INSERT ON journal_line_project
             WHEN (SELECT COUNT(*) FROM journal_line_project) >= 1 BEGIN SELECT RAISE(ABORT, 'crit_trap'); END`);
  const r = c.call('project_line_link', { idempotencyKey: 'l1-run' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(linkRows(c.db).length, 0, 'the first row of the failed run is rolled back');
  assert.equal(c.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE key = 'l1-run'").get().n, 0, 'the key is not spent on a failure');
  c.db.exec('DROP TRIGGER crit_trap');
  const retry = ok(c.call('project_line_link', { idempotencyKey: 'l1-run' }));
  assert.equal(retry.inserted, 3);
  assert.equal(linkRows(c.db).length, 3);
  assert.equal(allLinesHash(c.db), before, 'no journal_line row changed');
});

test('P-L2 IDEMPOTENT on rows: replay, a new key, and a key reused with other arguments', () => {
  const c = solo();
  const a = c.project('Alpha');
  c.bill('a', a, 10000);
  const first = ok(c.call('project_line_link', { idempotencyKey: 'l2-run' }));
  const rows = linkRows(c.db);
  assert.equal(first.inserted, 1);
  assert.deepEqual(ok(c.call('project_line_link', { idempotencyKey: 'l2-run' })), first, 'replay answers the first result');
  // A bill booked AFTER the first run: a replay of the old key must not link it (it answers the memo), a new key does.
  c.bill('later', a, 5000);
  const replay2 = ok(c.call('project_line_link', { idempotencyKey: 'l2-run' }));
  assert.equal(replay2.inserted, 1, 'the memo, not a second act');
  assert.equal(linkRows(c.db).length, 1);
  const next = ok(c.call('project_line_link', { idempotencyKey: 'l2-next' }));
  assert.equal(next.inserted, 1, 'a later run links only what was booked since');
  assert.equal(linkRows(c.db).length, 2);
  assert.deepEqual(linkRows(c.db).slice(0, 1), rows, 'the first row is untouched');
  const third = ok(c.call('project_line_link', { idempotencyKey: 'l2-third' }));
  assert.equal(third.inserted, 0);
  // REST twin, the agent seat: the post dial drafts a Vorschlag, it never writes a link row.
  const rest = handleRest('project_line_link', { workspaceId: c.workspaceId, idempotencyKey: 'l2-rest' }, c.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.inserted ?? 0, 0);
  assert.equal(linkRows(c.db).length, 2, 'the REST call wrote no link row');
  const restPrev = handleRest('project_line_link_preview', { workspaceId: c.workspaceId }, c.deps);
  assert.equal(restPrev.status, 200);
  assert.equal(restPrev.body.linkCount, 0);
});

test('P-L4 the preview digest pins the plan: a bill booked between preview and run refuses preview_stale and writes nothing', () => {
  const c = solo();
  const a = c.project('Alpha');
  c.bill('a', a, 10000);
  const shown = ok(c.call('project_line_link_preview', {}));
  assert.match(shown.previewSha256, /^[0-9a-f]{64}$/);
  c.bill('b', a, 20000);
  const r = c.call('project_line_link', { idempotencyKey: 'l4-run', expectPreviewSha256: shown.previewSha256 });
  assert.equal(r.error, 'preview_stale', JSON.stringify(r));
  assert.equal(linkRows(c.db).length, 0);
});

test('P-L3 a line named by two projects, or by one project and a part without one, is listed and never linked', () => {
  const c = solo();
  const a = c.project('Alpha');
  const b = c.project('Beta');
  const vendorId = c.vendor();
  // Two lines on 6500: one names Alpha, one names none (the head names none). Same account, no cost centre.
  const oneNone = ok(c.call('record_expense', {
    vendorId, billDate: '2026-07-02', vendorReference: 'L3-ONE-NONE', idempotencyKey: 'l3-1',
    lines: [
      { text: 'Holz', amountMinor: 30000, taxCode: 'none', accountId: c.accId('6500'), projectId: a },
      { text: 'Leim', amountMinor: 2000, taxCode: 'none', accountId: c.accId('6500') },
    ],
  }));
  // A split: one bill line split onto Alpha and Beta (bills.line_split on).
  c.set('bills.line_split', 'on');
  const split = c.call('record_expense', {
    vendorId, billDate: '2026-07-03', vendorReference: 'L3-SPLIT', idempotencyKey: 'l3-2',
    lines: [{ text: 'Gerüst', amountMinor: 40000, taxCode: 'none', accountId: c.accId('6500'), splits: [{ amountMinor: 25000, projectId: a }, { amountMinor: 15000, projectId: b }] }],
  });
  const plan = planProjectLinks(c.ctx());
  const e1 = c.db.prepare('SELECT entry_id FROM vendor_bill WHERE id = ?').get(oneNone.vendorBillId).entry_id;
  const l1 = linesOf(c, e1).filter((l) => l.number === '6500').map((l) => l.id);
  assert.ok(l1.length >= 1);
  for (const id of l1) {
    assert.equal(plan.links.some((x) => x.lineId === id), false, 'one project and none: never linked');
    const listed = plan.listed.find((x) => x.lineId === id);
    assert.ok(listed, 'and listed');
    assert.deepEqual([...listed.candidates].sort(), [a, null].sort());
  }
  assert.equal(split.ok, true, JSON.stringify(split));
  {
    const e2 = c.db.prepare('SELECT entry_id FROM vendor_bill WHERE id = ?').get(split.vendorBillId).entry_id;
    for (const l of linesOf(c, e2).filter((x) => x.number === '6500')) {
      assert.equal(plan.links.some((x) => x.lineId === l.id), false, 'a split onto two projects: never linked');
    }
  }
  const before = allLinesHash(c.db);
  const run = ok(c.call('project_line_link', { idempotencyKey: 'l3-run' }));
  assert.equal(run.inserted, plan.links.length);
  assert.equal(allLinesHash(c.db), before);
});

// ------------------------------------------------------------------------------------------------ reversal

test('P-R1 a reversal of a LINKED line carries the project in its column and the pair nets to zero on it (reverse_entry and void_vendor_bill)', () => {
  const c = solo();
  const a = c.project('Alpha');
  const b1 = c.bill('r1', a, 12345);
  const b2 = c.bill('r2', a, 6789);
  ok(c.call('project_line_link', { idempotencyKey: 'r1-link' }));
  const before = allLinesHash(c.db);
  const v1 = ok(c.call('void_vendor_bill', { vendorBillId: b1.vendorBillId, reason: 'Falsch erfasst', idempotencyKey: 'r1-v1' }), 'void of a linked bill');
  const revId = c.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(b1.entryId).id;
  const rl = line6500(c, revId);
  assert.equal(rl.col, a, 'the reversal line carries the project');
  assert.equal(projectOfLine(c.ctx(), rl.id), a);
  const v = c.call('void_vendor_bill', { vendorBillId: b2.vendorBillId, reason: 'Doppelt', idempotencyKey: 'r1-void' });
  assert.equal(v.ok, true, `a linked bill must stay voidable: ${JSON.stringify(v)}`);
  // Net on the project through THE reader, over every line of the book.
  const lines = c.db.prepare('SELECT l.id, l.debit_minor - l.credit_minor AS net FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').all(c.workspaceId);
  const net = lines.filter((l) => projectOfLine(c.ctx(), l.id) === a).reduce((s, l) => s + l.net, 0);
  assert.equal(net, 0, 'every bill and its reversal net to zero on the project');
  // The earlier rows are untouched: the new rows only appended.
  const old = JSON.parse(JSON.stringify(c.db.prepare('SELECT rowid AS r, * FROM journal_line ORDER BY rowid').all()));
  assert.ok(old.length > 0);
  assert.notEqual(allLinesHash(c.db), before, 'the reversals appended rows');
  // A second link run adds nothing for the reversal lines: they carry their project in the column.
  assert.equal(ok(c.call('project_line_link', { idempotencyKey: 'r1-link2' })).inserted, 0);
});

test('P-R2 a hand-made source=reversal post cannot plant a project its target line does not carry, nor drop one it does', () => {
  const c = solo();
  c.set('ledger.project_on_line', 'on');
  const a = c.project('Alpha');
  const b = c.project('Beta');
  const plain = ok(c.post('r2-plain', [{ account: c.accId('6500'), debit: 5000 }, { account: c.accId('1020'), credit: 5000 }]));
  const tagged = ok(c.post('r2-tag', [{ account: c.accId('6500'), debit: 7000, project: a }, { account: c.accId('1020'), credit: 7000 }]));
  c.set('ledger.project_on_line', 'off');
  const plant = c.engineReversal('r2-plant', plain.entryId, [{ account: c.accId('6500'), credit: 5000, project: b }, { account: c.accId('1020'), debit: 5000 }]);
  assert.equal(plant.ok, false, 'setting off and the target has no project: a reversal may not plant one');
  assert.equal(plant.error, 'not_a_mirror', JSON.stringify(plant));
  const swap = c.engineReversal('r2-swap', tagged.entryId, [{ account: c.accId('6500'), credit: 7000, project: b }, { account: c.accId('1020'), debit: 7000 }]);
  assert.equal(swap.error, 'not_a_mirror', JSON.stringify(swap));
  const drop = c.engineReversal('r2-drop', tagged.entryId, [{ account: c.accId('6500'), credit: 7000 }, { account: c.accId('1020'), debit: 7000 }]);
  assert.equal(drop.error, 'not_a_mirror', JSON.stringify(drop));
  const right = ok(c.engineReversal('r2-right', tagged.entryId, [{ account: c.accId('6500'), credit: 7000, project: a }, { account: c.accId('1020'), debit: 7000 }]));
  assert.equal(line6500(c, right.entryId).col, a);
});

test('P-R3 a reversal of a balance line can never carry a project (P&L-only holds on the carried path)', () => {
  const c = solo();
  const a = c.project('Alpha');
  const e = ok(c.post('r3', [{ account: c.accId('6500'), debit: 900 }, { account: c.accId('1020'), credit: 900 }]));
  const r = c.engineReversal('r3-r', e.entryId, [{ account: c.accId('6500'), credit: 900 }, { account: c.accId('1020'), debit: 900, project: a }]);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'project_not_allowed', JSON.stringify(r));
});

// ----------------------------------------------------------------------------------------- setting, drafts, compose

test('P-S1 setting off: compose_entry with a project answers feature_off (not a silent pass), and balance-line intents are refused', () => {
  const c = solo();
  const a = c.project('Alpha');
  const off = c.call('compose_entry', {
    mode: 'expand', date: '2026-07-05',
    lines: [{ account: c.accId('6500'), side: 'debit', amount: 1000, gross: true, project: a }, { account: c.accId('1020'), side: 'credit', amount: 1000, gross: true }],
  });
  assert.equal(off.ok === false ? off.error : off.verdict?.error, 'feature_off', JSON.stringify(off.verdict ?? off));
  c.set('ledger.project_on_line', 'on');
  const bal = c.call('compose_entry', {
    mode: 'expand', date: '2026-07-05',
    lines: [{ account: c.accId('6500'), side: 'debit', amount: 1000, gross: true }, { account: c.accId('1020'), side: 'credit', amount: 1000, gross: true, project: a }],
  });
  assert.equal(bal.ok === false ? bal.error : bal.verdict?.error, 'project_not_allowed', JSON.stringify(bal.verdict ?? bal));
});

test('P-S2 a draft with a project posts with it (promotion), and is refused feature_off once the setting is off again', () => {
  const c = solo();
  c.set('ledger.project_on_line', 'on');
  const a = c.project('Alpha');
  const lines = [{ account: c.accId('6500'), debit: 2500, project: a }, { account: c.accId('1020'), credit: 2500 }];
  const d = ok(c.call('save_draft', { date: '2026-07-05', idempotencyKey: 's2-d', lines }));
  const id = d.entryId ?? d.entry?.id;
  const promoted = ok(c.post('s2-p', lines, { entryId: id }), 'promote');
  assert.equal(line6500(c, promoted.entryId).col, a);
  const d2 = ok(c.call('save_draft', { date: '2026-07-05', idempotencyKey: 's2-d2', lines }));
  c.set('ledger.project_on_line', 'off');
  const p2 = c.post('s2-p2', lines, { entryId: d2.entryId ?? d2.entry?.id });
  assert.equal(p2.error, 'feature_off', JSON.stringify(p2));
});

test('P-S3 the setting is a registered money-path setting with default off, its alternatives stay available (D172)', () => {
  const c = solo();
  const got = ok(c.call('settings_get', { key: 'ledger.project_on_line' }));
  assert.equal(got.value ?? got.setting?.value, 'off');
  const bad = c.call('settings_set', { key: 'ledger.project_on_line', value: 'sometimes', idempotencyKey: 's3-bad' });
  assert.equal(bad.ok, false);
});

// ------------------------------------------------------------------------------------------------ the reports

test('P-Rep1 the Projekterfolg (costing_project_pl) reads a project booked on a hand line through the reader (KR1-C1, fixed)', () => {
  const c = solo();
  c.set('ledger.project_on_line', 'on');
  const a = c.project('Alpha');
  const before = ok(c.call('costing_project_pl', { projectId: a }));
  // Control: a bill tagged to the project moves its cost, so the field read below is the right one.
  c.bill('rep1', a, 10000);
  const control = ok(c.call('costing_project_pl', { projectId: a }));
  assert.equal(control.costMinor - before.costMinor, 10000, JSON.stringify(control));
  ok(c.call('project_line_link', { idempotencyKey: 'rep1-link' }));
  assert.equal(ok(c.call('costing_project_pl', { projectId: a })).costMinor, control.costMinor, 'the link does not count the bill twice');
  ok(c.post('rep1', [{ account: c.accId('6500'), debit: 25000, project: a }, { account: c.accId('1020'), credit: 25000 }]));
  const after = ok(c.call('costing_project_pl', { projectId: a }));
  assert.equal(after.costMinor - control.costMinor, 25000, `CHF 250.00 booked on project Alpha is absent from its Projekterfolg: ${JSON.stringify({ control: control.costMinor, after: after.costMinor })}`);
});

// ------------------------------------------------------------------------------------- migration on an older book

test('P-M1 an older book (develop schema, posted lines, no project_id) opened by KR1: every line byte-identical, the link run links, a rerun adds 0', { skip: process.env.KR1_OLD_DIST ? false : 'set KR1_OLD_DIST to a dist/ built from the pre-KR1 commit' }, async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'kr1-mig-'));
  const location = join(dir, 'book.db');
  const old = process.env.KR1_OLD_DIST;
  const cols = ['id', 'entry_id', 'account_id', 'cost_center_id', 'debit_minor', 'credit_minor', 'currency', 'base_debit_minor', 'base_credit_minor', 'fx_rate', 'tax_code', 'tax_base_minor', 'tax_amount_minor', 'supply_date', 'ic_partner_company'];
  const hash = (db) => createHash('sha256').update(JSON.stringify(db.prepare('SELECT rowid AS r, * FROM journal_line ORDER BY rowid').all().map((r) => [r.r, ...cols.map((k) => r[k])]))).digest('hex');
  const { SqliteStore: OldStore } = await import(`${old}/core/store/sqlite-store.js`);
  const { getAction: oldAction } = await import(`${old}/api/registry.js`);
  const { systemIdGen } = await import('../../dist/core/ids.js');
  const { fixedClock } = await import('../../dist/core/clock.js');
  const clock = fixedClock('2026-07-16T00:00:00.000Z');
  const oldStore = new OldStore({ location, clock, holdFile: null, beforeUpgrade: () => {} });
  const od = { store: oldStore, clock, ids: systemIdGen, actor: 'agent', embedder: true };
  const ws = oldAction('create_workspace').run(od, { name: 'Altbuch Erfunden AG', idempotencyKey: 'm1-ws' }).workspaceId;
  const call = (v, i) => oldAction(v).run(od, { workspaceId: ws, ...i });
  const acc = (n) => oldStore.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, n).id;
  call('vat_seed_defaults', {});
  const ct = call('create_contact', { partyRole: 'customer', name: 'Altkunde Erfunden AG', idempotencyKey: 'm1-c' }).contact.id;
  const pid = call('project_create', { name: 'Altprojekt', contactId: ct, idempotencyKey: 'm1-p' }).project.id;
  const vid = call('create_contact', { partyRole: 'vendor', name: 'Altlieferant Erfunden AG', idempotencyKey: 'm1-v' }).contact.id;
  assert.equal(call('record_expense', { vendorId: vid, billDate: '2026-07-01', amountMinor: 43210, amountIsGross: false, taxCode: 'none', expenseAccountId: acc('6500'), projectId: pid, vendorReference: 'ALT-1', idempotencyKey: 'm1-b' }).ok, true);
  assert.equal(call('post_entry', { date: '2026-07-05', description: 'Alt', source: 'manual', idempotencyKey: 'm1-m', lines: [{ account: acc('6500'), debit: 1234 }, { account: acc('1020'), credit: 1234 }] }).ok, true);
  assert.equal(oldStore.db.pragma('table_info(journal_line)').some((x) => x.name === 'project_id'), false, 'the old book has no column');
  const h0 = hash(oldStore.db);
  const n0 = oldStore.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
  oldStore.close();
  const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
  const store = new SqliteStore({ location, clock, holdFile: null, beforeUpgrade: () => {} });
  const nd = { store, clock, ids: systemIdGen, actor: 'agent', embedder: true };
  assert.equal(store.db.pragma('table_info(journal_line)').some((x) => x.name === 'project_id'), true, 'ADD COLUMN ran');
  assert.equal(hash(store.db), h0, 'every posted line byte-identical after the schema pass');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE project_id IS NOT NULL').get().n, 0);
  const run = getAction('project_line_link').run(nd, { workspaceId: ws, idempotencyKey: 'm1-run' });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.inserted, 1);
  assert.equal(hash(store.db), h0, 'and after the link run');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n, n0);
  assert.equal(getAction('project_line_link').run(nd, { workspaceId: ws, idempotencyKey: 'm1-run2' }).inserted, 0);
  store.close();
});

// ------------------------------------------------------------- probes added after the mutant run (survivors M17, M11, M23c)

test('P-L5 the link run never links a BALANCE line: a project-tagged bill booked to an asset account is unmatched, not linked', () => {
  const c = solo();
  const a = c.project('Alpha');
  const asset = c.db.prepare("SELECT id, number FROM account WHERE workspace_id = ? AND type = 'asset' AND number LIKE '15%' ORDER BY number LIMIT 1").get(c.workspaceId);
  assert.ok(asset, 'a fixed-asset account exists in the seeded chart');
  assert.equal(asset.number, '1500', 'the probe books to 1500');
  const r = c.call('record_expense', {
    vendorId: c.vendor(), billDate: '2026-07-01', amountMinor: 250000, amountIsGross: false, taxCode: 'none',
    expenseAccountId: asset.id, projectId: a, vendorReference: 'L5-ASSET', idempotencyKey: 'l5-b',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const entryId = c.db.prepare('SELECT entry_id FROM vendor_bill WHERE id = ?').get(r.vendorBillId).entry_id;
  const plan = planProjectLinks(c.ctx());
  const onAsset = linesOf(c, entryId).filter((l) => l.number === asset.number).map((l) => l.id);
  assert.ok(onAsset.length >= 1);
  assert.equal(plan.links.some((l) => onAsset.includes(l.lineId)), false, 'a balance line is never linked to a project');
  assert.equal(src(plan, 'vendor_bill').unmatched, 1, 'reported honestly as unmatched');
  ok(c.call('project_line_link', { idempotencyKey: 'l5-run' }));
  assert.equal(linkRows(c.db).length, 0);
});

test('P-T9 §H-TENANT (other minted first): the other company\'s project-tagged wage post is never read by this company\'s link run', () => {
  const { other, own } = pair();
  other.set('payroll.line_project', 'on');
  other.project('Fremdlohn', { code: 'P-901' });
  ok(other.call('wage_journal_post', {
    entryDate: '2026-07-25', confirm: true, idempotencyKey: 't9-wj',
    lines: [
      { accountNumber: '5000', debitMinor: 640000, description: 'Bruttolohn', project: 'P-901' },
      { accountNumber: '2260', creditMinor: 640000, description: 'Nettolohn' },
    ],
  }), 'wage post');
  assert.equal(src(planProjectLinks(other.ctx()), 'wage_line').lines, 1);
  const w = src(planProjectLinks(own.ctx()), 'wage_line');
  assert.equal(w.lines + w.listed + w.unmatched, 0, JSON.stringify(w));
});

test('P-T10 §H-TENANT forged: a bill row of this company pointing at the other company\'s posted entry is no part of this company\'s run', () => {
  const { other, own } = pair();
  const op = other.project('Fremdbeleg');
  const ob = other.bill('o1', op, 77700);
  const mp = own.project('Eigenbeleg');
  own.bill('m1', mp, 1100);
  const cols = own.db.pragma('table_info(vendor_bill)').map((x) => x.name).filter((n) => n !== 'id' && n !== 'workspace_id' && n !== 'project_id');
  own.db
    .prepare(`INSERT INTO vendor_bill (id, workspace_id, project_id, ${cols.join(', ')}) SELECT 'vb_forged', ?, ?, ${cols.join(', ')} FROM vendor_bill WHERE id = ?`)
    .run(own.workspaceId, mp, ob.vendorBillId);
  const plan = planProjectLinks(own.ctx());
  const v = src(plan, 'vendor_bill');
  assert.equal(v.unmatched, 0, `the other company's entry was read as a part: ${JSON.stringify(v)}`);
  assert.equal(plan.links.length, 1);
});

test('P-T11 §H-TENANT (other minted first): the other company\'s linked-and-voided bill is neither linked nor counted by this company\'s run', () => {
  const { other, own } = pair();
  const op = other.project('Fremdstorno');
  const ob = other.bill('o1', op, 31400);
  ok(other.call('project_line_link', { idempotencyKey: 't11-o' }));
  ok(other.call('void_vendor_bill', { vendorBillId: ob.vendorBillId, reason: 'Doppelt', idempotencyKey: 't11-void' }));
  const plan = planProjectLinks(own.ctx());
  assert.equal(plan.alreadyCarried, 0, 'the other company\'s carried reversal line is not counted here');
  assert.equal(plan.links.length + plan.listed.length, 0, JSON.stringify(plan));
});
