// @ts-nocheck
// Independent critic, round 1, of `claude/sec-payer-rest-c` at 4cbbd26d1 (D319, A42 §4.7). The report is
// `docs/planning/critics/sec-payer-rest-critic-r1.md`; F-numbers name its findings. The one `todo` left is
// a known limit (F5); the other findings are repaired and their tests hold the repair, beside the guards that held.
// SYNTHETIC BY CONSTRUCTION: the invented platform of `support.mjs`; every person, address and file is invented here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createBackup } from '../../dist/core/data/index.js';
import { handleRest } from '../../dist/api/rest.js';
import { importLines } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, setTemplate, julyFile, must, rows } from './support.mjs';

const PAYER = 'Zyxlena Quorbel';
const BELEGE = 'settlement.agent_sees_belege';
const TEXT = 'settlement.entry_text_payer';
const COPY = 'settlement.agent_whole_book_copy';
const pdf = (words) => Buffer.from(`%PDF-1.4\n% ${words}\n%%EOF\n`, 'latin1').toString('base64');
const dir = () => ({ backupDir: mkdtempSync(join(tmpdir(), 'till-critic-payer-')) });

let n = 0;
const set = (t, key, value, ctx = t.ctx) => must(settingsSet(ctx, { key, value, reason: 'Testfall (erfunden)', idempotencyKey: `set-${(n += 1)}` }));
const door = (t, deps = {}) => (actor, verb, input = {}) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...t.deps, ...deps, actor }).body;

/** The July file whose first sale names the invented payer everywhere a producer may write one. */
function named() {
  const f = julyFile();
  const sale = f.events[0];
  sale.counterparty = PAYER;
  Object.assign(sale.refs, { counterpartyName: PAYER, counterpartyEmail: 'zyxlena@example.invalid', kundin: PAYER });
  return f;
}

/** A processor payout booked from its bank line, a Beleg on that line and one on its entry. */
function payoutBooked(mode, events) {
  const t = settlementWorld({ payoutBooking: mode });
  setTemplate(t);
  set(t, BELEGE, 'withheld');
  must(importSettlement(t.ctx, { settlement: { ...julyFile(), events }, idempotencyKey: 'imp' }));
  const total = events.filter((e) => e.kind === 'sale').reduce((s, e) => s + Math.round(Number(e.amount) * 100), 0);
  const bankTxnId = importLines(t, { statementId: 'ZF-7', entries: [{ ref: 'PO81', amountMinor: total, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_81', date: '2026-07-08' }] }).lines.PO81;
  const run = door(t);
  const target = run('studio', 'list_bank_inbox', { status: 'all' }).lines.find((l) => l.bankTxnId === bankTxnId).proposal.target;
  const entryId = must(run('studio', 'book_bank_line', { bankTxnId, target, idempotencyKey: 'book' })).entryId;
  const fileOn = (entityKind, entityId) => {
    const id = run('studio', 'files_upload', { filename: `${PAYER} ${entityKind}.pdf`, mime: 'application/pdf', contentBase64: pdf(`${PAYER} ${entityKind}`), idempotencyKey: `u-${entityKind}` }).file.id;
    must(run('studio', 'files_link', { fileId: id, entityKind, entityId, idempotencyKey: `l-${entityKind}` }));
    return id;
  };
  return { t, run, entryId, bankTxnId, onLine: fileOn('bank_txn', bankTxnId), onEntry: fileOn('journal_entry', entryId) };
}
const ev = (id, kind, day, amount, net, vat) => ({ id, kind, day, currency: 'CHF', amount, net, vat: vat === null ? null : { code: 'P', rate: 8.1, amount: vat }, refs: { payoutId: 'zf_po_81' }, ...(kind === 'sale' ? { counterparty: PAYER } : {}) });
const JULY = [ev('kw:sale:81', 'sale', '2026-07-06', '216.20', '200.00', '16.20'), ev('zf_po_81', 'bank_payout', '2026-07-06', '-216.20', '-216.20', null)];
/** Sold on 28 June, paid out in July: the ordinary case at every turn of a quarter. */
const QUARTER_TURN = [ev('kw:sale:80', 'sale', '2026-06-28', '324.30', '300.00', '24.30'), ev('zf_po_81', 'bank_payout', '2026-07-06', '-324.30', '-324.30', null)];

const refusedFor = (w, fileId) => {
  const r = w.run('agent', 'files_get_content', { fileId });
  return [r.ok === true ? 'opened' : r.key, JSON.stringify(w.run('agent', 'files_search')).includes(PAYER) ? 'name shown' : 'name withheld'];
};

// --- F1: the Beleg of a payout that books nothing itself -------------------------------------------------------------

test('[F1 control] breakdown, the sale and the payout in one quarter: both Belege are withheld', () => {
  const w = payoutBooked('breakdown', JULY);
  assert.deepEqual([refusedFor(w, w.onLine), refusedFor(w, w.onEntry)], [[BELEGE, 'name withheld'], [BELEGE, 'name withheld']]);
});

for (const [name, mode, events] of [
  ['breakdown (the default), every sale of the payout in the quarter before', 'breakdown', QUARTER_TURN],
  ['members_via_clearing, any payout', 'members_via_clearing', JULY],
]) {
  test(`[F1] ${name}: the Belege on the payout's bank line and on its entry are withheld`, () => {
    const w = payoutBooked(mode, events);
    assert.deepEqual([refusedFor(w, w.onLine), refusedFor(w, w.onEntry)], [[BELEGE, 'name withheld'], [BELEGE, 'name withheld']]);
  });
}

// --- F2: the opt-in applies where its description says ---------------------------------------------------------------
// r1 asked that `name` reach every imported event, as its description promised. Decided in the repair: the description
// says where it applies, and this test holds the behaviour to it in all three booking modes.

test('[F2] entry_text_payer = name names the payer where the import books each event itself, and nowhere else, as its description says', () => {
  for (const mode of ['transfer_only', 'members_via_clearing', 'breakdown']) {
    const t = settlementWorld({ payoutBooking: mode });
    setTemplate(t);
    set(t, TEXT, 'name');
    must(importSettlement(t.ctx, { settlement: { ...julyFile(), events: JULY }, idempotencyKey: 'imp' }));
    const run = door(t);
    if (mode !== 'transfer_only') {
      const bankTxnId = importLines(t, { statementId: 'ZF-7', entries: [{ ref: 'PO81', amountMinor: 21620, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_81', date: '2026-07-08' }] }).lines.PO81;
      const target = run('studio', 'list_bank_inbox', { status: 'all' }).lines.find((l) => l.bankTxnId === bankTxnId).proposal.target;
      must(run('studio', 'book_bank_line', { bankTxnId, target, idempotencyKey: 'book' }));
    }
    const texts = t.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ?').all(t.workspaceId).map((r) => r.description);
    assert.ok(texts.length > 0);
    assert.equal(texts.some((d) => d.includes(PAYER)), mode === 'transfer_only', `${mode}: ${JSON.stringify(texts)}`);
    const { description } = run('studio', 'settings_get', { key: TEXT }).setting;
    assert.match(description.en, /Applies only where the turnover import books each event itself \(Booking a processor payout = transfer_only\).*never who paid/);
    assert.match(description['de-CH'], /Gilt nur, wo der Umsatz-Import jedes Ereignis selbst bucht .*= transfer_only.*nie die zahlende Person/);
  }
});

// --- F3: a standing backup rule the agent wrote ----------------------------------------------------------------------

/** A daily backup rule written by `author`, enabled by a person, run one day before and one day after an import. */
function backupRule(author) {
  const t = settlementWorld();
  setTemplate(t);
  const d = dir();
  let now = '2026-07-20T06:00:00.000Z';
  set(t, COPY, 'refuse'); // the opt-in since the owner's answer (D319)
  const run = door(t, { ...d, clock: { now: () => now } });
  // Under the default dial the agent's rule waits as a Vorschlag, and the approver becomes its author.
  if (author === 'agent') must(run('studio', 'set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: 'dial' }));
  let made = run(author, 'create_automation_rule', { name: 'Sicherung', trigger: { event: 'schedule.daily' }, action: { tool: 'create_backup', inputTemplate: {} }, enabled: true, idempotencyKey: 'r' });
  if (made.drafted === true) made = must(run('studio', 'approve_drafted_action', { actionId: made.actionId })).result;
  must(made);
  const tick = (at) => {
    now = at;
    must(run('studio', 'run_due_automations', {}));
    return t.store.db.prepare("SELECT status, error_code AS code, actor FROM automation_run WHERE workspace_id = ? AND action_tool = 'create_backup' ORDER BY started_at, id").all(t.workspaceId).at(-1);
  };
  must(run('studio', 'enable_automation_rule', { ruleId: made.rule.ruleId }));
  return { t, d, run, tick, ruleId: made.rule.ruleId, importNow: () => must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' })) };
}

test('[F3 control] a backup rule a person wrote runs before and after an import', () => {
  const w = backupRule('studio');
  assert.equal(w.tick('2026-07-22T06:00:00.000Z')?.status, 'ok');
  w.importNow();
  assert.equal(w.tick('2026-07-24T06:00:00.000Z')?.status, 'ok');
});

test('[F3 guard] a backup rule the agent wrote (dial customize = auto) stops at the first import, and its run log says why', () => {
  const w = backupRule('agent');
  assert.deepEqual(w.tick('2026-07-22T06:00:00.000Z'), { status: 'ok', code: null, actor: 'agent' });
  w.importNow();
  assert.deepEqual(w.tick('2026-07-24T06:00:00.000Z'), { status: 'failed', code: 'setting_locked', actor: 'agent' });
  assert.deepEqual(readdirSync(w.d.backupDir), ['backup_1.tillbackup'], 'no backup after the import');
  assert.equal(w.run('studio', 'get_automation_rule', { ruleId: w.ruleId }).rule.lastRun.status, 'failed');
});

test('[F3] a person learns that the standing backup stopped', () => {
  const w = backupRule('agent');
  w.importNow();
  w.tick('2026-07-24T06:00:00.000Z');
  assert.match(JSON.stringify(w.run('studio', 'attention_list', {})), /Sicherung|automation_run|backup/i);
});

// --- Copies ----------------------------------------------------------------------------------------------------------

const tree = (d) => readdirSync(d, { recursive: true }).map((p) => String(p).split('\\').join('/').replace(/^[^/]+\/?/, '')).filter((p) => p !== '').sort();

test('[F4] a person\'s scoped export of a book without one settlement event is what it was: documents included', () => {
  const t = settlementWorld();
  const d = dir();
  const run = door(t, d);
  must(run('studio', 'files_upload', { filename: 'vertrag.pdf', mime: 'application/pdf', contentBase64: pdf('Vertrag (erfunden)'), idempotencyKey: 'u' }));
  must(run('studio', 'export_workspace', { scope: ['account', 'stored_file'], idempotencyKey: 'x' }));
  assert.ok(tree(d.backupDir).some((p) => p.startsWith('documents/')), JSON.stringify(tree(d.backupDir)));
});

test('[copy guard] a book without settlement events: the agent backs up, exports whole and scoped, documents included', () => {
  const t = settlementWorld();
  const d = dir();
  const run = door(t, d);
  must(run('agent', 'files_upload', { filename: 'vertrag.pdf', mime: 'application/pdf', contentBase64: pdf('Vertrag (erfunden)'), idempotencyKey: 'u' }));
  must(run('agent', 'create_backup', { idempotencyKey: 'b' }));
  must(run('agent', 'export_workspace', { idempotencyKey: 'x' }));
  must(run('agent', 'export_workspace', { scope: ['journal_entry'], idempotencyKey: 'xs' }));
  assert.ok(tree(d.backupDir).some((p) => p.startsWith('documents/')));
});

test('[F5] refuse keeps a copy from the agent, not the payers: it is told the path of the copy a person made', { todo: 'F5, a known limit (A42 §4.7): list_backups answers artifactRef to the same seat (on develop too); the owner chose allow as the default' }, () => {
  const t = settlementWorld();
  setTemplate(t);
  set(t, COPY, 'refuse');
  const run = door(t, dir());
  must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' }));
  const made = must(run('studio', 'create_backup', { idempotencyKey: 'b' }));
  assert.equal(run('agent', 'create_backup', { idempotencyKey: 'b2' }).key, COPY);
  assert.doesNotMatch(JSON.stringify(run('agent', 'list_backups')), new RegExp(made.artifactRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('[copy guard] §H-TENANT: the settlement events of one workspace refuse nothing in another', () => {
  const t = settlementWorld();
  setTemplate(t);
  set(t, COPY, 'refuse');
  const b = secondWorkspace(t);
  set(b, COPY, 'refuse');
  must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' }));
  const d = dir();
  assert.equal(door(t, d)('agent', 'create_backup', { idempotencyKey: 'a' }).key, COPY);
  must(door(t, d)('agent', 'create_backup', { workspaceId: b.workspaceId, idempotencyKey: 'b' }));
});

test('[copy guard] an observed event is enough: under the default breakdown nothing is booked, and the copy is refused', () => {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  set(t, COPY, 'refuse');
  must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' }));
  assert.equal(rows(t.store, t.workspaceId).events, 0);
  assert.equal(door(t, dir())('agent', 'create_backup', { idempotencyKey: 'a' }).key, COPY);
});

test('[copy guard] the refused backup writes no history row, so nothing that asks for a backup on record (the migration gate) is satisfied by it', () => {
  const t = settlementWorld();
  setTemplate(t);
  set(t, COPY, 'refuse');
  must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' }));
  const r = createBackup({ store: t.store, clock: t.clock, ids: t.ids, actor: 'agent', ...dir() }, { workspaceId: t.workspaceId, idempotencyKey: 'p' });
  assert.deepEqual([r.ok, r.error, r.key], [false, 'setting_locked', COPY]);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM backups WHERE workspace_id = ?').get(t.workspaceId).n, 0);
});

// --- Existing books: posted rows, idempotency ------------------------------------------------------------------------

const ledger = (t) => JSON.stringify([
  t.store.db.prepare('SELECT * FROM journal_entry ORDER BY id').all(),
  t.store.db.prepare('SELECT * FROM journal_line ORDER BY id').all(),
  t.store.db.prepare('SELECT * FROM settlement_event ORDER BY id').all(),
]);

for (const [first, second] of [['name', 'omit'], ['omit', 'name']]) {
  test(`[INVARIANT] append-only and idempotent on rows: the same file under ${first}, then under ${second}, same key and new key`, () => {
    const t = settlementWorld();
    setTemplate(t);
    set(t, TEXT, first);
    must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' }));
    const before = ledger(t);
    const counted = rows(t.store, t.workspaceId);
    set(t, TEXT, second);
    must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' }));
    const again = must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp-2' }));
    assert.equal(again.booked, 0);
    assert.equal(ledger(t), before);
    assert.deepEqual(rows(t.store, t.workspaceId), counted);
  });
}

test('[INVARIANT] omit and name book the same dates, refs, accounts, amounts and tax codes: only the text differs', () => {
  const figures = ['omit', 'name'].map((mode) => {
    const t = settlementWorld();
    setTemplate(t);
    set(t, TEXT, mode);
    must(importSettlement(t.ctx, { settlement: named(), idempotencyKey: 'imp' }));
    return JSON.stringify([
      t.store.db.prepare('SELECT id, date, ref, status, source, reverses_entry_id FROM journal_entry ORDER BY id').all(),
      t.store.db.prepare('SELECT * FROM journal_line ORDER BY id').all(),
    ]);
  });
  assert.equal(figures[0], figures[1]);
});

// --- Settings --------------------------------------------------------------------------------------------------------

test('[settings guard] the agent changes none of the three through a configuration package or a rule', () => {
  const t = settlementWorld();
  const run = door(t);
  for (const [key, value] of [[TEXT, 'name'], [BELEGE, 'withheld'], [COPY, 'refuse']]) {
    const settings = { [key]: value };
    const pack = { format: 'till.config', formatVersion: 1, layers: { settings } };
    const diff = run('agent', 'config_diff', { package: pack });
    const applied = run('agent', 'config_apply', { package: pack, expectPreviewSha256: diff.previewSha256, reason: 'erfunden', idempotencyKey: `p-${key}` });
    assert.equal(applied.error, 'human_only', JSON.stringify(applied));
    const rule = run('agent', 'create_automation_rule', { name: 'x', trigger: { event: 'schedule.daily' }, action: { tool: 'settings_set', inputTemplate: { key, value, reason: 'x' } }, enabled: true, idempotencyKey: `r-${key}` });
    assert.ok(rule.ok === false || rule.drafted === true, JSON.stringify(rule));
    assert.equal(run('studio', 'settings_get', { key }).setting.value, { [TEXT]: 'omit', [BELEGE]: 'shown', [COPY]: 'allow' }[key]);
  }
});

// --- F6: the reviewed payer and the booked payer ----------------------------------------------------------------------

test('[F6 guard] omit: a payer changed after the review books the same figures, and the event stores the new payer', () => {
  const t = settlementWorld();
  setTemplate(t);
  const run = door(t);
  const seen = must(run('studio', 'settlement_review', { settlement: named() }));
  const other = named();
  other.events[0].counterparty = 'Andere Person';
  const res = run('studio', 'import_settlement', { settlement: other, expectReviewSha256: seen.reviewSha256, idempotencyKey: 'imp' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(t.store.db.prepare('SELECT counterparty FROM settlement_event WHERE workspace_id = ? AND event_id = ?').get(t.workspaceId, other.events[0].id).counterparty, 'Andere Person');
  const texts = JSON.stringify(t.store.db.prepare('SELECT description FROM journal_entry').all());
  assert.doesNotMatch(texts, /Andere Person|Zyxlena/, 'no entry names either payer');
});

// --- F7: the agent's search ------------------------------------------------------------------------------------------

test('[F7] the agent finds an event by the plain ids a producer writes: refund, balance transaction, self-bill, order number', () => {
  const t = settlementWorld();
  setTemplate(t);
  const f = named();
  const ids = { refundId: 're_q1', stripeBalanceTransactionId: 'txn_q1', selfBillNumber: 'SB-q1', orderNumber: '4711-q1' };
  Object.assign(f.events[0].refs, ids, { invoiceNumber: 'INV-q1', payoutId: 'po_q1' });
  must(importSettlement(t.ctx, { settlement: f, idempotencyKey: 'imp' }));
  const hits = (actor, q) => door(t)(actor, 'search_global', { q }).results.length;
  for (const q of ['INV-q1', 'po_q1']) assert.ok(hits('agent', q) > 0, q);
  assert.equal(hits('agent', PAYER), 0);
  assert.deepEqual(Object.values(ids).filter((q) => hits('studio', q) === 0), [], 'a person finds each');
  assert.deepEqual(Object.values(ids).filter((q) => hits('agent', q) === 0), []);
});

// --- withheld: the person is not over-withheld, a second link does not open it ------------------------------------------

test('[beleg guard] withheld: a person opens and finds every Beleg; a second file with the same bytes stays closed to the agent', () => {
  const w = payoutBooked('breakdown', JULY);
  const bytes = pdf(`${PAYER} journal_entry`);
  const copy = must(w.run('studio', 'files_upload', { filename: 'kopie.pdf', mime: 'application/pdf', contentBase64: bytes, idempotencyKey: 'copy' })).file.id;
  assert.equal(w.run('agent', 'files_get_content', { fileId: copy }).key, BELEGE);
  for (const id of [w.onLine, w.onEntry, copy]) assert.equal(must(w.run('studio', 'files_get_content', { fileId: id })).ok, true);
  assert.ok(JSON.stringify(w.run('studio', 'files_search', { q: PAYER })).includes(PAYER));
});

test('[beleg guard] §H-TENANT: a settlement Beleg of one workspace hides nothing in another, the same bytes included', () => {
  const w = payoutBooked('breakdown', JULY);
  const b = secondWorkspace(w.t);
  set(b, BELEGE, 'withheld', { ...w.t.ctx, workspaceId: b.workspaceId });
  const run = (actor, verb, input) => door(w.t)(actor, verb, { workspaceId: b.workspaceId, ...input });
  const id = must(run('studio', 'files_upload', { filename: 'gleich.pdf', mime: 'application/pdf', contentBase64: pdf(`${PAYER} journal_entry`), idempotencyKey: 'same' })).file.id;
  assert.equal(must(run('agent', 'files_get_content', { fileId: id })).ok, true);
});

test('[beleg guard] a reopened payout line keeps both Belege withheld', () => {
  const w = payoutBooked('breakdown', JULY);
  must(w.run('studio', 'reopen_bank_line', { bankTxnId: w.bankTxnId, reason: 'erfunden', idempotencyKey: 'ro' }));
  assert.deepEqual([refusedFor(w, w.onLine), refusedFor(w, w.onEntry)], [[BELEGE, 'name withheld'], [BELEGE, 'name withheld']]);
});
