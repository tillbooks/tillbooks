// @ts-nocheck
/**
 * KR1 landing fix (the payroll door reader `wageLineProjects`, the dropped schema probes) NON-AUTHOR critic probes,
 * docs/planning/critics/kr1-landing-fix-critic.md. Every company, project, account and amount is SYNTHETIC (invented
 * for this file). No probe here exposed a defect: each holds a fence or a claim of the fix that the builder's suites
 * left unasserted (mutant D2 of the report survived them), so each runs as a plain test.
 *
 * §H-TENANT probes mint the OTHER company FIRST, so an unscoped read lands on the other company's row, never by luck
 * on this one's.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { planProjectLinks } from '../../dist/core/ledger/projectLine.js';
import { wageLineProjects } from '../../dist/core/payroll/lineProject.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let seq = 0;
function company(name, deps) {
  seq += 1;
  const tag = `lf${seq}`;
  const { workspaceId, accId } = mintWorkspace(deps, name, `lf-ws-${seq}`);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  assert.equal(call('settings_set', { key: 'payroll.line_project', value: 'on', idempotencyKey: `${tag}-s` }).ok, true);
  const c = call('create_contact', { partyRole: 'customer', name: `Bauherrschaft ${tag} Erfunden AG`, idempotencyKey: `${tag}-c` });
  const p = call('project_create', { name: `Projekt ${tag}`, code: 'P-77', contactId: c.contact.id, idempotencyKey: `${tag}-p` });
  assert.equal(p.ok, true, JSON.stringify(p));
  const wage = (key, debit) => {
    const r = call('wage_journal_post', {
      entryDate: '2026-07-25', confirm: true, idempotencyKey: `${tag}-${key}`,
      lines: [
        { accountNumber: '5000', debitMinor: debit, description: 'Bruttolohn', project: 'P-77' },
        { accountNumber: '2260', creditMinor: debit, description: 'Nettolohn' },
      ],
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return deps.store.db.prepare('SELECT id, posted_entry_id FROM wage_journal_posts WHERE id = ?').get(r.wageJournalPostId);
  };
  return { deps, db: deps.store.db, workspaceId, accId, call, projectId: p.project.id, wage, ctx: () => makeContext(deps.store, { workspaceId }) };
}

function pair() {
  const deps = freshDeps();
  const other = company('Fremdfirma Erfunden AG', deps);
  const own = company('Eigenfirma Erfunden GmbH', deps);
  return { other, own };
}

const linkRows = (db, ws) => db.prepare('SELECT * FROM journal_line_project WHERE workspace_id = ? ORDER BY rowid').all(ws);
const src = (plan) => plan.sources.find((s) => s.source === 'wage_line');

test('LF-P1 §H-TENANT door (other minted first): a row of this company naming the OTHER company\'s wage post is never answered by the door, never counted, never linked', () => {
  const { other, own } = pair();
  const ow = other.wage('w1', 640000);
  const oLine = other.db.prepare(`SELECT l.id, l.account_id FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '5000'`).get(ow.posted_entry_id);
  own.wage('w1', 120000);
  // Forged: this company's row, its own project, pointing at the other company's post, agreeing with the other's line
  // (account and amounts), so only the tenant fences stand between it and a link onto the other company's line.
  own.db
    .prepare(
      `INSERT INTO wage_journal_line_project (id, workspace_id, wage_journal_post_id, line_index, project_id, account_id, debit_minor, credit_minor, entry_date)
       VALUES ('wjlp_lf_forged', ?, ?, 0, ?, ?, 640000, 0, '2026-07-25')`,
    )
    .run(own.workspaceId, ow.id, own.projectId, oLine.account_id);
  const rows = wageLineProjects(own.ctx());
  assert.equal(rows.length, 1, `the door answers this company's one real row only: ${JSON.stringify(rows)}`);
  assert.notEqual(rows[0].postedEntryId, ow.posted_entry_id, 'never the other company\'s posted entry');
  const w = src(planProjectLinks(own.ctx()));
  assert.deepEqual({ lines: w.lines, listed: w.listed, unmatched: w.unmatched }, { lines: 1, listed: 0, unmatched: 0 }, 'the forged row is not even counted unmatched: the door never read it');
  assert.equal(own.call('project_line_link', { idempotencyKey: 'lf-p1' }).ok, true);
  assert.equal(linkRows(own.db, own.workspaceId).some((r) => r.line_id === oLine.id), false);
  assert.equal(own.db.prepare('SELECT COUNT(*) AS n FROM journal_line_project WHERE line_id = ?').get(oLine.id).n, 0, 'no company links the other company\'s line');
});

test('LF-P2 the door answers the six KR1 fields and nothing personal; the source key is wage_line', () => {
  const { own } = pair();
  own.wage('w1', 333300);
  const rows = wageLineProjects(own.ctx());
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['accountId', 'creditMinor', 'debitMinor', 'lineIndex', 'postedEntryId', 'projectId']);
  assert.deepEqual(planProjectLinks(own.ctx()).sources.map((s) => s.source), ['vendor_bill', 'expense_line', 'wage_line', 'time_entry', 'po_line', 'reversal']);
});

test('LF-P3 the dropped existence probes: a book missing every probed table (an older schema) gets each back at open, and the preview, the link run and the Projekterfolg answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kr1-lf-'));
  const location = join(dir, 'book.db');
  const clock = fixedClock('2026-07-16T00:00:00.000Z');
  const first = new SqliteStore({ location, clock, holdFile: null, beforeUpgrade: () => {} });
  const d1 = { store: first, clock, ids: sequenceIdGen(), actor: 'agent', embedder: true };
  const ws = getAction('create_workspace').run(d1, { name: 'Altbuch Erfunden AG', idempotencyKey: 'lf-ws' }).workspaceId;
  first.close();
  // Older schema, simulated: the tables the fix stopped probing did not exist yet (vendor_bill_line and
  // wage_journal_line_project arrived on 24/25.11.2026). Drop them with their indexes and triggers.
  const probed = ['wage_journal_line_project', 'vendor_bill_line', 'time_entry', 'expense_line'];
  const raw = new Database(location);
  raw.pragma('foreign_keys = OFF');
  for (const t of probed) raw.exec(`DROP TABLE IF EXISTS ${t}`);
  const left = new Set(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  for (const t of probed) assert.equal(left.has(t), false, `${t} dropped`);
  raw.close();
  const store = new SqliteStore({ location, clock, holdFile: null, beforeUpgrade: () => {} });
  const d2 = { store, clock, ids: sequenceIdGen(), actor: 'agent', embedder: true };
  const now = new Set(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  for (const t of probed) assert.equal(now.has(t), true, `${t} is created again at store open`);
  for (const t of ['vendor_bill', 'vendor_credit', 'payment', 'payment_allocation', 'expense_claim', 'document', 'wage_journal_posts']) assert.equal(now.has(t), true, t);
  const prev = getAction('project_line_link_preview').run(d2, { workspaceId: ws });
  assert.equal(prev.ok, true, JSON.stringify(prev));
  assert.equal(prev.linkCount, 0);
  const run = getAction('project_line_link').run(d2, { workspaceId: ws, idempotencyKey: 'lf-run' });
  assert.equal(run.ok, true, JSON.stringify(run));
  // The Projekterfolg walks every side-owned table's foreign keys (`entryColumnsOf`, its probe dropped too).
  const c = getAction('create_contact').run(d2, { workspaceId: ws, partyRole: 'customer', name: 'Altkunde Erfunden AG', idempotencyKey: 'lf-c' });
  const p = getAction('project_create').run(d2, { workspaceId: ws, name: 'Altprojekt', contactId: c.contact.id, idempotencyKey: 'lf-p' });
  const pl = getAction('costing_project_pl').run(d2, { workspaceId: ws, projectId: p.project.id });
  assert.equal(pl.ok, true, JSON.stringify(pl));
  assert.equal(pl.costMinor, 0);
  store.close();
});
