// @ts-nocheck
// Security audit 12.2026 (S20, D319): what the entry-text reader (`entry-text-masked.test.mjs`) does not cover. A governed
// seat that may not see payers (`settlement.agent_sees_email` = `masked`) does not learn one from
//   1. a new booking: the import leaves the payer out of the text (`settlement.entry_text_payer`, `omit` | `name`);
//   2. a match on a text it cannot read: the search over the producer's free-form refs, the bank inbox proposal;
//   3. the Beleg of a settlement booking, once a person withholds it (`settlement.agent_sees_belege`);
//   4. a copy of the book (`settlement.agent_whole_book_copy`).
// SYNTHETIC BY CONSTRUCTION: the invented July file of `support.mjs`; every person, address and text is invented here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { createBankAccount } from '../../dist/core/banking/index.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { makeContext } from '../../dist/core/context.js';
import { hiddenBelege } from '../../dist/core/settlement/payerBelege.js';
import { fileNameOf } from '../../dist/api/vorschlag-facts.js';
import { vorschlagBelege } from '../../dist/core/files/belegeView.js';
import { handleRest } from '../../dist/api/rest.js';
import { importLines, issueInvoice, MAIN_IBAN } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, setTemplate, templateKinds, julyFile, must, SYSTEM, PROCESSOR } from './support.mjs';

const PAYER = 'Lena Beispiel';
const SALE = 'kw:sale:1001';
const EVERY_PAYER = ['Lena Beispiel', 'Ida Muster', 'Coach Erfunden', 'Max Erfunden', 'Coach Zweite', 'lena.beispiel@'];
const BELEGE = 'settlement.agent_sees_belege';
const COPY = 'settlement.agent_whole_book_copy';
const INVOICE = Buffer.from('%PDF-1.4\n% Rechnung KW-R-0001 an Lena Beispiel, Musterweg 1 (erfunden)\n%%EOF\n', 'latin1');

const set = (t, key, value, ctx = t.ctx) => must(settingsSet(ctx, { key, value, reason: 'Testfall (erfunden)', idempotencyKey: `set-${key}-${value}` }));
const sale = (f) => f.events.find((e) => e.id === SALE);
const pdf = (words) => Buffer.from(`%PDF-1.4\n% ${words}\n%%EOF\n`, 'latin1').toString('base64');

/** The July file booked, the first sale with its invoice attached; `run(actor, verb, input)` is a call on the REST door. */
function booked({ settings = {}, mut, fileName = 'Rechnung Paula Dateiname.pdf' } = {}) {
  const t = settlementWorld();
  setTemplate(t);
  for (const [key, value] of Object.entries(settings)) set(t, key, value);
  const f = julyFile();
  mut?.(f);
  const rep = must(importSettlement(t.ctx, { settlement: f, idempotencyKey: 'imp', attachments: [{ fileName, contentBase64: INVOICE.toString('base64'), documentNumber: 'KW-R-0001' }] }));
  const W = t.workspaceId;
  const run = (actor, verb, input = {}, deps = {}) => handleRest(verb, { workspaceId: W, ...input }, { ...t.deps, actor, ...deps }).body;
  const fileId = t.store.db.prepare("SELECT id FROM stored_file WHERE workspace_id = ? AND entity_kind = 'journal_entry'").get(W).id;
  return { t, W, run, fileId, entryId: rep.events.find((e) => e.id === SALE).entryId };
}
const textOf = (t, entryId) => t.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ? AND id = ?').get(t.workspaceId, entryId).description;
const agentCtx = (t, workspaceId = t.workspaceId) => makeContext(t.store, { workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });

// --- 1. At write ---------------------------------------------------------------------------------------------------

test('[write] by default the entry text is the event text alone, and who paid stays on the event', () => {
  const { t, W, entryId } = booked();
  assert.equal(textOf(t, entryId), 'Kundenzahlung');
  const texts = t.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ?').all(W).map((r) => r.description ?? '');
  for (const p of EVERY_PAYER) assert.equal(texts.some((d) => d.includes(p)), false, p);
  assert.equal(t.store.db.prepare('SELECT counterparty FROM settlement_event WHERE workspace_id = ? AND event_id = ?').get(W, SALE).counterparty, PAYER);
});

test('[write] an event with a payer and no text books without a text under omit, with the payer under name', () => {
  const mut = (f) => delete sale(f).description;
  const omit = booked({ mut });
  assert.equal(textOf(omit.t, omit.entryId), null);
  const name = booked({ mut, settings: { 'settlement.entry_text_payer': 'name' } });
  assert.equal(textOf(name.t, name.entryId), PAYER);
});

test('[write] name writes the payer; switching back rewrites no posted row and applies to the next import', () => {
  const { t, entryId } = booked({ settings: { 'settlement.entry_text_payer': 'name' } });
  assert.equal(textOf(t, entryId), `Kundenzahlung - ${PAYER}`);
  set(t, 'settlement.entry_text_payer', 'omit');
  assert.equal(textOf(t, entryId), `Kundenzahlung - ${PAYER}`);
  const next = { ...julyFile(), events: [{ ...sale(julyFile()), id: 'kw:sale:9001', document: { type: 'client_invoice', number: 'KW-R-9001' } }] };
  const rep = must(importSettlement(t.ctx, { settlement: next, idempotencyKey: 'imp-2' }));
  assert.equal(textOf(t, rep.events[0].entryId), 'Kundenzahlung');
});

test('[settings] all three are a person\'s: an agent\'s settings_set waits as a Vorschlag and stores nothing', () => {
  const { t, W, run } = booked();
  for (const [key, value] of [['settlement.entry_text_payer', 'name'], [BELEGE, 'withheld'], [COPY, 'refuse']]) {
    assert.equal(run('agent', 'settings_set', { key, value, idempotencyKey: `a-${key}` }).drafted, true, key);
  }
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key IN ('settlement.entry_text_payer', ?, ?)").get(W, BELEGE, COPY).n, 0);
});

// --- 2. No match on what is withheld -------------------------------------------------------------------------------

test('[search] a payer under any key of the free-form refs is not searchable for an agent; an id is, and a person searches all', () => {
  const { run } = booked({
    mut: (f) => Object.assign(sale(f).refs, { chargeId: 'ch_inv_9', kundin: PAYER, billingAddress: 'Musterweg 1', client: 'lena.beispiel@example.invalid', contact: 'Frau Beispiel' }),
  });
  const events = (actor, q) => run(actor, 'search_global', { q }).results.filter((x) => x.entityKind === 'settlement_event').length;
  for (const q of [PAYER, 'Musterweg', 'lena.beispiel@', 'Frau Beispiel', 'kundin']) {
    assert.ok(events('studio', q) > 0, `a person finds the event by ${q}`);
    assert.equal(events('agent', q), 0, `the agent finds the event by ${q}`);
  }
  assert.ok(events('agent', 'ch_inv_9') > 0);
});

test('[bank inbox] a proposal is never found by a payer the reader cannot see', () => {
  const t = settlementWorld();
  set(t, 'settlement.entry_text_payer', 'name');
  set(t, 'settlement.clearing_on_bank_account', 'allow');
  const kinds = templateKinds(t);
  must(handleRest('set_settlement_template', { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1020'), kinds, idempotencyKey: 'tpl' }, { ...t.deps, actor: 'studio' }).body);
  must(importSettlement(t.ctx, { settlement: { ...julyFile(), events: [sale(julyFile())] }, idempotencyKey: 'imp' }));
  // A line of another amount from the same person: only the text of the earlier booking ties the two together.
  importLines(t, { statementId: 'ST-9', entries: [{ ref: 'L9', amountMinor: 7700, cd: 'CRDT', date: '2026-07-20', name: PAYER, ustrd: 'Danke' }] });
  const proposal = (actor) => JSON.stringify(handleRest('list_bank_inbox', { workspaceId: t.workspaceId, status: 'all' }, { ...t.deps, actor }).body.lines.map((l) => l.proposal));
  assert.match(proposal('studio'), new RegExp(t.acc('3400')), 'a person is offered the account of the earlier booking');
  assert.doesNotMatch(proposal('agent'), new RegExp(t.acc('3400')));
});

// --- 3. Belege by link ---------------------------------------------------------------------------------------------

test('[beleg] by default the agent opens the invoice and reads its name (the owner\'s answer)', () => {
  const { run, fileId } = booked();
  assert.equal(run('agent', 'files_get_content', { fileId }).contentBase64, INVOICE.toString('base64'));
  assert.equal(run('agent', 'files_search', { q: 'Paula' }).files.length, 1);
});

test('[beleg] withheld: the same invoice waiting in the Belegeingang stands in Pendenzen without its name for the agent', () => {
  const { t, run } = booked();
  must(run('studio', 'capture_document', { contentBase64: INVOICE.toString('base64'), mime: 'application/pdf', filename: 'Rechnung Paula Kopie.pdf', idempotencyKey: 'cap-1' }));
  const row = (actor) => run(actor, 'attention_list', { queueId: 'captures_waiting' }).items.map((i) => i.titleParams.file);
  assert.deepEqual([row('agent'), row('studio')], [['Rechnung Paula Kopie.pdf'], ['Rechnung Paula Kopie.pdf']], 'shown, the default');
  set(t, BELEGE, 'withheld');
  assert.deepEqual([row('agent'), row('studio')], [[''], ['Rechnung Paula Kopie.pdf']], 'the receipt still waits, its name is withheld');
});

test('[beleg] withheld: no byte, no name, no title and no hit by name for the agent; a person reads all of it', () => {
  const { t, W, run, fileId, entryId } = booked({ settings: { [BELEGE]: 'withheld' } });
  const refusal = run('agent', 'files_get_content', { fileId });
  assert.deepEqual([refusal.error, refusal.key, refusal.value, refusal.contentBase64], ['setting_locked', BELEGE, 'withheld', undefined]);
  const linked = (actor) => run(actor, 'files_list_linked', { entityKind: 'journal_entry', entityId: entryId }).files;
  assert.deepEqual(linked('agent').map((f) => [f.id, f.title, f.filename, f.nameHidden]), [[fileId, null, null, true]], 'it still learns that there is a Beleg');
  assert.deepEqual(linked('studio').map((f) => [f.filename, 'nameHidden' in f]), [['Rechnung Paula Dateiname.pdf', false]]);
  for (const q of ['Paula', 'dateiname', 'Rechnung Paula']) {
    assert.deepEqual(run('agent', 'files_search', { q }).files, [], q);
    assert.equal(run('studio', 'files_search', { q }).files.length, 1, q);
  }
  assert.doesNotMatch(JSON.stringify(run('agent', 'files_search')), /Paula/);
  // The two views of a Vorschlag that name a filed Beleg.
  assert.deepEqual(vorschlagBelege(agentCtx(t), 'none', [{ fileId }]).map((b) => [b.filename, b.nameHidden]), [[null, true]]);
  assert.deepEqual([fileNameOf(agentCtx(t), fileId), fileNameOf(t.ctx, fileId)], [null, 'Rechnung Paula Dateiname.pdf']);
  assert.equal(vorschlagBelege(t.ctx, 'none', [{ fileId }])[0].filename, 'Rechnung Paula Dateiname.pdf');
  assert.equal(run('studio', 'files_get_content', { fileId }).contentBase64, INVOICE.toString('base64'));
  assert.equal(t.store.db.prepare('SELECT filename FROM stored_file WHERE workspace_id = ? AND id = ?').get(W, fileId).filename, 'Rechnung Paula Dateiname.pdf');
});

test('[beleg] settlement.agent_sees_email = shown opens the Beleg too', () => {
  const { run, fileId } = booked({ settings: { [BELEGE]: 'withheld', 'settlement.agent_sees_email': 'shown' } });
  assert.equal(run('agent', 'files_get_content', { fileId }).contentBase64, INVOICE.toString('base64'));
});

test('[beleg] the link decides: a copy of the bytes, and the Beleg of a storno are withheld; any other file is not', () => {
  const { t, run, entryId } = booked({ settings: { [BELEGE]: 'withheld' } });
  const upload = (contentBase64, key, link) => {
    const id = run('studio', 'files_upload', { filename: `${key}.pdf`, mime: 'application/pdf', contentBase64, idempotencyKey: key }).file.id;
    if (link) must(run('studio', 'files_link', { fileId: id, ...link, idempotencyKey: `${key}-link` }));
    return id;
  };
  const hidden = (fileId) => run('agent', 'files_get_content', { fileId }).key === BELEGE;
  assert.equal(hidden(upload(INVOICE.toString('base64'), 'kopie')), true, 'the same content filed elsewhere');
  const reversal = must(reverseEntry(t.ctx, { entryId, date: '2026-07-30', reason: 'erfunden', idempotencyKey: 'rev' })).reversalId;
  assert.equal(hidden(upload(pdf('Gutschrift (erfunden)'), 'gutschrift', { entityKind: 'journal_entry', entityId: reversal })), true);
  const own = must(run('studio', 'post_entry', { date: '2026-07-20', source: 'manual', description: 'Eigene Buchung', lines: [{ account: t.acc('6500'), debit: 100 }, { account: t.acc('1020'), credit: 100 }], idempotencyKey: 'own' })).entryId;
  assert.equal(hidden(upload(pdf('Quittung für Lena Beispiel (erfunden)'), 'quittung', { entityKind: 'journal_entry', entityId: own })), false, 'no byte decides');
  assert.equal(hidden(upload(pdf('Lena Beispiel'), 'lose')), false);
});

test('[beleg] a payout booked from its bank line (the default way): the Belege on the line and on the entry are withheld', () => {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  set(t, BELEGE, 'withheld');
  const event = (id, kind, amount, net, vat) => ({ id, kind, day: '2026-07-06', currency: 'CHF', amount, net, vat, refs: { payoutId: 'zf_po_81' } });
  const events = [event('kw:sale:81', 'sale', '216.20', '200.00', { code: 'P', rate: 8.1, amount: '16.20' }), event('zf_po_81', 'bank_payout', '-216.20', '-216.20', null)];
  must(importSettlement(t.ctx, { settlement: { ...julyFile(), events }, idempotencyKey: 'imp' }));
  const bankTxnId = importLines(t, { statementId: 'ZF-7', entries: [{ ref: 'PO81', amountMinor: 21620, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_81', date: '2026-07-08' }] }).lines.PO81;
  const run = (actor, verb, input) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...t.deps, actor }).body;
  const target = run('studio', 'list_bank_inbox', { status: 'all' }).lines.find((l) => l.bankTxnId === bankTxnId).proposal.target;
  const entryId = must(run('studio', 'book_bank_line', { bankTxnId, target, idempotencyKey: 'book' })).entryId;
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_event WHERE entry_id = ?').get(entryId).n, 0, 'no imported event is booked by this entry');
  for (const [entityKind, entityId] of [['bank_txn', bankTxnId], ['journal_entry', entryId]]) {
    const fileId = run('studio', 'files_upload', { filename: `${entityKind}.pdf`, mime: 'application/pdf', contentBase64: pdf(`Rechnung ${entityKind} (erfunden)`), idempotencyKey: `u-${entityKind}` }).file.id;
    assert.equal(run('agent', 'files_get_content', { fileId }).ok, true, 'before it is linked');
    must(run('studio', 'files_link', { fileId, entityKind, entityId, idempotencyKey: `l-${entityKind}` }));
    assert.equal(run('agent', 'files_get_content', { fileId }).key, BELEGE, entityKind);
  }
});

/** A settlement of one sale paid out as CHF 216.20 on 6 July, and its bank line of 8 July; nothing is booked from the line yet. */
function payoutLine(mode, { date = '2026-07-08', cd = 'CRDT', out = ['zf_po_81', 'bank_payout', '-216.20', '-216.20', null] } = {}) {
  const t = settlementWorld({ payoutBooking: mode });
  setTemplate(t);
  set(t, BELEGE, 'withheld');
  const event = (id, kind, amount, net, vat) => ({ id, kind, day: '2026-07-06', currency: 'CHF', amount, net, vat, refs: { payoutId: 'zf_po_81' } });
  const events = [event('kw:sale:81', 'sale', '216.20', '200.00', { code: 'P', rate: 8.1, amount: '16.20' }), event(...out)];
  must(importSettlement(t.ctx, { settlement: { ...julyFile(), events }, idempotencyKey: 'imp' }));
  const bankTxnId = importLines(t, { statementId: 'ZF-7', entries: [{ ref: 'PO81', amountMinor: 21620, cd, name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_81', date }] }).lines.PO81;
  const run = (actor, verb, input) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...t.deps, actor }).body;
  const file = (entityKind, entityId) => {
    const key = `${entityKind}-${entityId}`;
    const fileId = must(run('studio', 'files_upload', { filename: `${PAYER} ${key}.pdf`, mime: 'application/pdf', contentBase64: pdf(`Rechnung ${key} (erfunden)`), idempotencyKey: `u-${key}` })).file.id;
    must(run('studio', 'files_link', { fileId, entityKind, entityId, idempotencyKey: `l-${key}` }));
    return () => run('agent', 'files_get_content', { fileId }).key ?? 'opened';
  };
  return { t, run, bankTxnId, file };
}

for (const mode of ['breakdown', 'members_via_clearing', 'transfer_only']) {
  test(`[beleg] ${mode}: a Beleg on the payout's bank line is withheld while the line is open, once it is booked, on its entry, and after a reopen on the storno too`, () => {
    const { t, run, bankTxnId, file } = payoutLine(mode);
    const onLine = file('bank_txn', bankTxnId);
    assert.equal(onLine(), BELEGE, 'open');
    const target = mode === 'transfer_only'
      ? { kind: 'accounts', legs: [{ accountId: t.acc('1095'), amountMinor: 21620 }] }
      : run('studio', 'list_bank_inbox', { status: 'all' }).lines.find((l) => l.bankTxnId === bankTxnId).proposal.target;
    const entryId = must(run('studio', 'book_bank_line', { bankTxnId, target, idempotencyKey: 'book' })).entryId;
    const onEntry = file('journal_entry', entryId);
    assert.deepEqual([onLine(), onEntry()], [BELEGE, BELEGE], 'booked');
    must(run('studio', 'reopen_bank_line', { bankTxnId, reason: 'erfunden', idempotencyKey: 'ro' }));
    const storno = t.store.db.prepare('SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?').get(t.workspaceId, entryId).id;
    assert.deepEqual([onLine(), onEntry(), file('journal_entry', storno)()], [BELEGE, BELEGE, BELEGE], 'reopened');
  });
}

test('[beleg] a line that is not the payout stays open to the agent: four days off, money out, the amount of a refund, or a customer paying an invoice of the same amount', () => {
  const refund = ['kw:ref:81', 'refund', '-216.20', '-200.00', { code: 'P', rate: 8.1, amount: '-16.20' }];
  for (const other of [{ date: '2026-07-10' }, { cd: 'DBIT' }, { out: refund }]) {
    const w = payoutLine('breakdown', other);
    assert.equal(w.file('bank_txn', w.bankTxnId)(), 'opened', JSON.stringify(other));
  }
  const w = payoutLine('breakdown');
  const invoice = issueInvoice(w.t.ctx, { contactId: w.t.customerId, netMinor: 20000, key: 'inv-q' });
  must(w.run('studio', 'book_bank_line', { bankTxnId: w.bankTxnId, target: { kind: 'open_item', documentId: invoice.id }, idempotencyKey: 'book' }));
  assert.equal(w.file('bank_txn', w.bankTxnId)(), 'opened');
});

test('[beleg] §H-TENANT: the payout of one workspace hides no Beleg on a bank line of the same amount and day in another', () => {
  const { t, run, bankTxnId, file } = payoutLine('breakdown');
  const b = secondWorkspace(t);
  set(t, BELEGE, 'withheld', b.ctx);
  const account = must(createBankAccount(b.ctx, { name: 'Geschäftskonto B', iban: MAIN_IBAN, currency: 'CHF', ledgerAccountId: b.bankId, idempotencyKey: 'bank-b' })).bankAccountId;
  const line = importLines(t, { statementId: 'ZF-B', entries: [{ ref: 'KD1', amountMinor: 21620, cd: 'CRDT', name: 'Kundin Erfunden', ustrd: 'Zahlung', date: '2026-07-08' }] }, { ctx: b.ctx, bankAccountId: account }).lines.KD1;
  const inB = { workspaceId: b.workspaceId };
  const fileId = must(run('studio', 'files_upload', { ...inB, filename: 'b.pdf', mime: 'application/pdf', contentBase64: pdf('Beleg B (erfunden)'), idempotencyKey: 'u-b' })).file.id;
  must(run('studio', 'files_link', { ...inB, fileId, entityKind: 'bank_txn', entityId: line, idempotencyKey: 'l-b' }));
  assert.equal(must(run('agent', 'files_get_content', { ...inB, fileId })).ok, true);
  assert.equal(file('bank_txn', bankTxnId)(), BELEGE);
});

test('[beleg] §H-TENANT: a Beleg of one workspace is never in another\'s set', () => {
  const { t } = booked({ settings: { [BELEGE]: 'withheld' } });
  const b = secondWorkspace(t);
  set(t, BELEGE, 'withheld', b.ctx);
  assert.equal(hiddenBelege(agentCtx(t)).size, 1);
  assert.equal(hiddenBelege(agentCtx(t, b.workspaceId)).size, 0);
  assert.equal(hiddenBelege(t.ctx).size, 0, 'a person');
});

test('[beleg] withheld changes no import: a new invoice files, and a second use of one is judged as under shown', () => {
  const outcomes = ['shown', 'withheld'].map((mode) => {
    const { t, run } = booked({ settings: { [BELEGE]: mode } });
    const next = (n, contentBase64) => {
      const number = `KW-R-${n}`;
      const settlement = { ...julyFile(), events: [{ ...sale(julyFile()), id: `kw:sale:${n}`, document: { type: 'client_invoice', number } }] };
      const drafted = must(run('agent', 'import_settlement', { settlement, idempotencyKey: `imp-${n}`, attachments: [{ fileName: `${number}.pdf`, contentBase64, documentNumber: number }] }));
      const done = drafted.drafted === true ? must(run('studio', 'approve_drafted_action', { actionId: drafted.actionId })).result : drafted;
      return [done.events[0].outcome, done.events[0].code ?? null];
    };
    return [next(9001, pdf('Rechnung KW-R-9001 (erfunden)')), next(9002, INVOICE.toString('base64')), t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_event').get().n];
  });
  assert.deepEqual(outcomes[0][0], ['booked', null]);
  assert.deepEqual(outcomes[1], outcomes[0]);
});

// --- 4. Copies of the book -----------------------------------------------------------------------------------------

const bundle = () => ({ backupDir: mkdtempSync(join(tmpdir(), 'till-payer-copy-')) });
/** Every file under `dir`, as one text. */
const onDisk = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name)).toString('latin1'));

test('[copy] the agent\'s backup and export of a book with settlement events are refused by name, nothing is written, a person makes both', () => {
  const { run } = booked({ settings: { [COPY]: 'refuse' } });
  for (const verb of ['create_backup', 'export_workspace']) {
    const d = bundle();
    const r = run('agent', verb, { idempotencyKey: `c-${verb}` }, d);
    assert.deepEqual([r.error, r.key, r.value], ['setting_locked', COPY, 'refuse'], verb);
    assert.deepEqual(readdirSync(d.backupDir), []);
    // The refusal is not remembered: the same key works for the person.
    must(run('studio', verb, { idempotencyKey: `c-${verb}` }, d));
    // And the person's stored answer is not handed to the agent under that key.
    assert.equal(run('agent', verb, { idempotencyKey: `c-${verb}` }, d).error, 'setting_locked');
  }
});

test('[copy] an export of tables without payers is made, and carries no payer on disk, documents included', () => {
  const { run } = booked({ settings: { [COPY]: 'refuse' }, mut: (f) => (sale(f).refs.counterpartyEmail = 'lena.beispiel@example.invalid') });
  const d = bundle();
  must(run('agent', 'export_workspace', { scope: ['account', 'journal_line'], idempotencyKey: 'scoped' }, d));
  const files = onDisk(d.backupDir);
  assert.ok(files.length >= 3);
  for (const p of EVERY_PAYER) assert.equal(files.some((f) => f.includes(p)), false, p);
  // The probe reads what a whole export carries: the person's holds the payer and the invoice.
  const whole = bundle();
  must(run('studio', 'export_workspace', { idempotencyKey: 'whole' }, whole));
  assert.ok(onDisk(whole.backupDir).filter((f) => f.includes(PAYER)).length >= 2);
});

test('[copy] a scope that names a table with payers, an unknown table or nothing is the whole book', () => {
  const { run } = booked({ settings: { [COPY]: 'refuse' } });
  for (const scope of [['journal_entry'], ['account', 'settlement_event'], ['stored_file_blob'], ['account', 'a_table_added_later'], ['account', 7], []]) {
    const d = bundle();
    const r = run('agent', 'export_workspace', { scope, idempotencyKey: `s-${JSON.stringify(scope)}` }, d);
    assert.equal(r.ok, false, JSON.stringify(scope));
    assert.deepEqual(readdirSync(d.backupDir), []);
  }
});

test('[copy] by default, under shown, or in a book without a settlement event: the agent backs up and exports as before', () => {
  for (const settings of [{}, { [COPY]: 'refuse', 'settlement.agent_sees_email': 'shown' }]) {
    const { run } = booked({ settings });
    must(run('agent', 'create_backup', { idempotencyKey: 'b' }, bundle()));
    must(run('agent', 'export_workspace', { idempotencyKey: 'x' }, bundle()));
  }
  const t = settlementWorld();
  must(handleRest('create_backup', { workspaceId: t.workspaceId, idempotencyKey: 'b' }, { ...t.deps, actor: 'agent', ...bundle() }).body);
});

test('[copy] a person\'s scoped export writes documents/ whatever the scope, with settlement events in the book too; the agent\'s does not', () => {
  const { run } = booked({ settings: { [COPY]: 'refuse' } });
  const files = (actor) => {
    const d = bundle();
    must(run(actor, 'export_workspace', { scope: ['account'], idempotencyKey: `x-${actor}` }, d));
    return readdirSync(d.backupDir, { recursive: true }).filter((p) => String(p).includes('documents')).length > 0;
  };
  assert.deepEqual([files('studio'), files('agent')], [true, false]);
});

test('[copy] the setup step «Backup» is the agent\'s only where the agent may make one, whoever asks', () => {
  const step = (t, actor) => must(handleRest('setup_status', { workspaceId: t.workspaceId, show: 'all' }, { ...t.deps, actor }).body).steps.find((s) => s.id === 'S1').how.agent;
  const { t } = booked({ settings: { [COPY]: 'refuse' } });
  assert.deepEqual([step(t, 'studio'), step(t, 'agent')], ['person_only', 'person_only']);
  assert.equal(step({ ...t, workspaceId: secondWorkspace(t).workspaceId }, 'agent'), 'may_do', 'a book without settlement events');
  set(t, COPY, 'allow');
  assert.equal(step(t, 'agent'), 'may_do');
});

test('[copy] a refused backup rule waits in attention_list until the book allows the copy or the rule is off, and only in its own workspace', () => {
  const { t, W, run } = booked({ settings: { [COPY]: 'refuse' } });
  const rule = (id, tool, status, code, workspaceId = W) => {
    t.store.db.prepare(`INSERT INTO automation_rule (id, workspace_id, name, trigger_event, condition, action_tool, action_input, created_by, created_at, updated_at)
      VALUES (?, ?, ?, 'schedule.daily', 'null', ?, '{}', 'agent', '2026-07-01', '2026-07-01')`).run(id, workspaceId, `Regel ${id}`, tool);
    const ran = (n, s, c) => t.store.db.prepare(`INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at)
      VALUES (?, ?, ?, 'schedule.daily', ?, ?, ?, '{}', ?, 'agent', ?)`).run(`${id}-${n}`, workspaceId, id, `ref-${n}`, s, tool, c, `2026-07-0${n}`);
    ran(1, status === 'ok' ? 'failed' : 'ok', status === 'ok' ? 'setting_locked' : null);
    ran(2, status, code);
  };
  rule('r1', 'create_backup', 'failed', 'setting_locked');
  rule('r2', 'export_workspace', 'failed', 'setting_locked');
  rule('r3', 'create_backup', 'ok', null);
  rule('r4', 'create_backup', 'failed', 'export_destination_unwritable');
  const b = secondWorkspace(t);
  rule('r5', 'create_backup', 'failed', 'setting_locked', b.workspaceId);
  const waiting = (workspaceId = W) => run('studio', 'attention_list', { workspaceId, queueId: 'copy_rule_refused' }).items.map((i) => [i.entityId, i.deepLink.route, i.titleParams.rule]);
  assert.deepEqual(waiting(), [['r1', '/automations', 'Regel r1'], ['r2', '/automations', 'Regel r2']]);
  assert.deepEqual(waiting(b.workspaceId), [], 'the other workspace holds no settlement event');
  t.store.db.prepare("UPDATE automation_rule SET enabled = 0 WHERE id = 'r1'").run();
  assert.deepEqual(waiting().map(([id]) => id), ['r2']);
  set(t, COPY, 'allow');
  assert.deepEqual(waiting(), []);
});
