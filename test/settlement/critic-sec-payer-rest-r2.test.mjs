// @ts-nocheck
// Independent critic, round 2, of `claude/sec-payer-rest-c` at 80b18bcf4 (D319, A42 §4.7): the repair of round 1. The
// report is `docs/planning/critics/sec-payer-rest-critic-r2.md`. A `todo` asserts what A42 §4.7 says and fails today.
// SYNTHETIC BY CONSTRUCTION: the invented platform of `support.mjs`; every person and file is invented here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { handleRest } from '../../dist/api/rest.js';
import { importLines, issueInvoice } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, julyFile, must } from './support.mjs';

const PAYER = 'Zyxlena Quorbel';
const BELEGE = 'settlement.agent_sees_belege';
const COPY = 'settlement.agent_whole_book_copy';
const pdf = (words) => Buffer.from(`%PDF-1.4\n% ${words}\n%%EOF\n`, 'latin1').toString('base64');
let n = 0;
const set = (t, key, value) => must(settingsSet(t.ctx, { key, value, reason: 'Testfall (erfunden)', idempotencyKey: `set-${(n += 1)}` }));

/** Payout zf_po_81 of CHF 216.20 on 6 July, observed; `days` lists bank lines of the same amount. */
function world(mode, days) {
  // A42 section 19: the payers of these lines are known payers of the provider, so the payout is proposed.
  const t = settlementWorld({ payoutBooking: mode, payers: days.map((_, i) => `Absender ${i}`).join('; ') || 'Zahlfix Payments' });
  setTemplate(t);
  set(t, BELEGE, 'withheld');
  const refs = { payoutId: 'zf_po_81' };
  const events = [
    { id: 'kw:sale:81', kind: 'sale', day: '2026-07-06', currency: 'CHF', amount: '216.20', net: '200.00', vat: { code: 'P', rate: 8.1, amount: '16.20' }, refs },
    { id: 'zf_po_81', kind: 'bank_payout', day: '2026-07-06', currency: 'CHF', amount: '-216.20', net: '-216.20', vat: null, refs },
  ];
  must(importSettlement(t.ctx, { settlement: { ...julyFile(), events }, idempotencyKey: 'imp' }));
  const lines = importLines(t, { statementId: 'S', entries: days.map((date, i) => ({ ref: `L${i}`, amountMinor: 21620, cd: 'CRDT', name: `Absender ${i}`, ustrd: `Zahlung ${i}`, date })) }).lines;
  const run = (actor, verb, input = {}) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...t.deps, actor }).body;
  const book = (i, target) => must(run('studio', 'book_bank_line', { bankTxnId: lines[`L${i}`], target, idempotencyKey: `book-${i}` })).entryId;
  const file = (entityKind, entityId) => {
    const key = `${entityKind}-${entityId}`;
    const fileId = must(run('studio', 'files_upload', { filename: `${PAYER} ${key}.pdf`, mime: 'application/pdf', contentBase64: pdf(key), idempotencyKey: `u-${key}` })).file.id;
    must(run('studio', 'files_link', { fileId, entityKind, entityId, idempotencyKey: `l-${key}` }));
    return () => run('agent', 'files_get_content', { fileId }).key ?? 'opened';
  };
  const proposal = (i) => run('studio', 'list_bank_inbox', { status: 'all' }).lines.find((l) => l.bankTxnId === lines[`L${i}`]).proposal?.target;
  return { t, run, lines, book, file, proposal, onLine: (i) => file('bank_txn', lines[`L${i}`]) };
}

for (const mode of ['breakdown', 'members_via_clearing', 'transfer_only']) {
  test(`[window guard] ${mode}: exactly three days before and after is the payout's line, four days is not`, () => {
    const w = world(mode, ['2026-07-02', '2026-07-03', '2026-07-09', '2026-07-10']);
    assert.deepEqual([0, 1, 2, 3].map((i) => w.onLine(i)()), ['opened', BELEGE, BELEGE, 'opened']);
  });
}

test('[beleg guard] another amount or another currency on the payout day is not the payout; a line without a booking date counts by its value date', () => {
  const change = (sql) => {
    const w = world('breakdown', ['2026-07-08']);
    const read = w.onLine(0);
    assert.equal(read(), BELEGE);
    assert.equal(w.t.store.db.prepare(`UPDATE bank_txn SET ${sql} WHERE id = ?`).run(w.lines.L0).changes, 1);
    return read();
  };
  assert.equal(change('amount_minor = 21621'), 'opened');
  assert.equal(change("currency = 'EUR'"), 'opened');
  assert.equal(change("booking_date = NULL, value_date = '2026-07-08', created_at = '2026-09-01T00:00:00.000Z'"), BELEGE);
});

test('[beleg guard] a customer payment without a document (kind contact) of the payout amount stays open to the agent, on the line and on its entry', () => {
  const w = world('breakdown', ['2026-07-08']);
  const entryId = w.book(0, { kind: 'contact', contactId: w.t.customerId });
  assert.deepEqual([w.onLine(0)(), w.file('journal_entry', entryId)()], ['opened', 'opened']);
});

test('[N1] a line that settles an invoice stays readable, also when it is matched to the payment already recorded', { todo: 'known limit, named in A42 §4.7 since the r2 repair: this line is withheld although it is no payout' }, () => {
  const w = world('breakdown', ['2026-07-08']);
  const invoice = issueInvoice(w.t.ctx, { contactId: w.t.customerId, netMinor: 20000, key: 'inv' });
  const { entryId } = must(w.run('studio', 'record_payment', { direction: 'incoming', date: '2026-07-08', amountMinor: 21620, bankAccountId: w.t.bankId, allocations: [{ documentId: invoice.id, amountMinor: 21620 }], intent: 'post_payment', idempotencyKey: 'pay' }));
  assert.equal(typeof entryId, 'string');
  w.book(0, { kind: 'existing_entry', entryId });
  assert.deepEqual([w.onLine(0)(), w.file('journal_entry', entryId)()], ['opened', 'opened']);
});

test('[N1] A42 §4.7 names every unrelated line it withholds: another line of the same amount and days, booked straight to revenue, and its entry', { todo: 'known limit, named in A42 §4.7 since the r2 repair: this line is withheld although it is no payout' }, () => {
  const w = world('breakdown', ['2026-07-08', '2026-07-07']);
  w.book(0, w.proposal(0));
  const entryId = w.book(1, { kind: 'accounts', legs: [{ accountId: w.t.acc('3400'), amountMinor: 21620 }] });
  assert.equal(w.onLine(0)(), BELEGE, 'the payout itself');
  assert.deepEqual([w.onLine(1)(), w.file('journal_entry', entryId)()], ['opened', 'opened']);
});

test('[beleg guard] a payout line first settled against an invoice by mistake is withheld again once it is reopened', () => {
  const w = world('breakdown', ['2026-07-08']);
  const invoice = issueInvoice(w.t.ctx, { contactId: w.t.customerId, netMinor: 20000, key: 'inv' });
  const read = w.onLine(0);
  w.book(0, { kind: 'open_item', documentId: invoice.id });
  assert.equal(read(), 'opened');
  must(w.run('studio', 'reopen_bank_line', { bankTxnId: w.lines.L0, reason: 'erfunden', idempotencyKey: 'ro' }));
  assert.equal(read(), BELEGE);
});

test('[INVARIANT] reading Belege and Pendenzen writes no ledger row, and booking the payout twice with one key books it once', () => {
  const w = world('breakdown', ['2026-07-08']);
  const ledger = () => JSON.stringify(['journal_entry', 'journal_line', 'settlement_event', 'settlement_event_override', 'bank_line_decision'].map((x) => w.t.store.db.prepare(`SELECT * FROM ${x}`).all()));
  const target = w.proposal(0);
  w.book(0, target);
  const read = w.onLine(0);
  const before = ledger();
  w.book(0, target);
  read();
  w.run('agent', 'files_search');
  w.run('agent', 'attention_list');
  w.run('agent', 'setup_status');
  assert.equal(ledger(), before);
});

/** A daily backup rule the agent wrote (dial customize = auto), enabled by a person, on a book with settlement events. */
function agentRule(condition) {
  const w = world('transfer_only', []);
  set(w.t, COPY, 'refuse'); // the opt-in since the owner's answer (D319)
  const deps = { backupDir: mkdtempSync(join(tmpdir(), 'till-critic-r2-')) };
  let now = '2026-07-20T06:00:00.000Z';
  const run = (actor, verb, input = {}) => handleRest(verb, { workspaceId: w.t.workspaceId, ...input }, { ...w.t.deps, ...deps, clock: { now: () => now }, actor }).body;
  must(run('studio', 'set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: 'dial' }));
  const made = must(run('agent', 'create_automation_rule', { name: 'Sicherung', trigger: { event: 'schedule.daily' }, action: { tool: 'create_backup', inputTemplate: {} }, ...(condition ? { condition } : {}), idempotencyKey: 'r' }));
  must(run('studio', 'enable_automation_rule', { ruleId: made.rule.ruleId }));
  const day = (at) => { now = `${at}T06:00:00.000Z`; must(run('studio', 'run_due_automations')); };
  const waiting = () => run('studio', 'attention_list').items.filter((i) => i.queueId === 'copy_rule_refused').map((i) => i.titleParams.rule);
  const last = () => w.t.store.db.prepare("SELECT status, error_code FROM automation_run WHERE rule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(made.rule.ruleId);
  return { w, run, day, waiting, last, ruleId: made.rule.ruleId };
}

test('[F3 guard] a refused backup rule stands once in attention_list after several refused days, leaves with a run that works, and comes back with the next refusal', () => {
  const r = agentRule();
  assert.deepEqual(r.waiting(), []);
  r.day('2026-07-22');
  r.day('2026-07-23');
  r.day('2026-07-24');
  assert.deepEqual(r.waiting(), ['Sicherung']);
  set(r.w.t, COPY, 'allow');
  assert.deepEqual(r.waiting(), [], 'the setting allows the copy');
  r.day('2026-07-25');
  assert.equal(r.last().status, 'ok');
  set(r.w.t, COPY, 'refuse');
  assert.deepEqual(r.waiting(), [], 'the last run worked');
  r.day('2026-07-26');
  assert.deepEqual(r.waiting(), ['Sicherung']);
  must(r.run('studio', 'disable_automation_rule', { ruleId: r.ruleId }));
  assert.deepEqual(r.waiting(), []);
});

test('[N2] a refused backup rule stays in attention_list when a later run was only skipped: no backup was made since', () => {
  const r = agentRule();
  r.day('2026-07-22');
  assert.deepEqual(r.waiting(), ['Sicherung']);
  r.w.t.store.db.prepare(`INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at)
    VALUES ('later', ?, ?, 'schedule.daily', 'later', 'skipped_condition', 'create_backup', '{}', 'agent', '2026-07-23T06:00:00.000Z')`).run(r.w.t.workspaceId, r.ruleId);
  assert.deepEqual(r.waiting(), ['Sicherung']);
});

test('[F4 guard] scoped exports: a person and a book without settlement events get documents/, a refused agent does not, and gets it under allow', () => {
  const documents = (w, actor, workspaceId = w.t.workspaceId) => {
    const backupDir = mkdtempSync(join(tmpdir(), 'till-critic-r2-'));
    must(handleRest('export_workspace', { workspaceId, scope: ['account'], idempotencyKey: `x-${(n += 1)}` }, { ...w.t.deps, backupDir, actor }).body);
    return readdirSync(backupDir, { recursive: true }).some((p) => String(p).endsWith('.bin'));
  };
  const w = world('breakdown', ['2026-07-08']);
  w.onLine(0);
  set(w.t, COPY, 'refuse');
  assert.deepEqual([documents(w, 'studio'), documents(w, 'agent')], [true, false]);
  set(w.t, COPY, 'allow');
  assert.equal(documents(w, 'agent'), true);
  const t = settlementWorld();
  must(handleRest('files_upload', { workspaceId: t.workspaceId, filename: 'v.pdf', mime: 'application/pdf', contentBase64: pdf('v'), idempotencyKey: 'u' }, { ...t.deps, actor: 'studio' }).body);
  assert.deepEqual([documents({ t }, 'studio'), documents({ t }, 'agent')], [true, true]);
});
