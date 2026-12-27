// @ts-nocheck
/**
 * US-A12.29: A SERIE THAT MAILS THE INVOICES IT ISSUES. Real seams: the MCP door, the dial, the scheduler, `send_invoice` with a
 * transport that only collects. SYNTHETIC BY CONSTRUCTION: every company, address and number is invented (the QR-IBAN is SIX's sample).
 *
 * THE RULE: TILL mails only what equals the last invoice a person sent, apart from its number, its dates and its period.
 * HOW IT BITES: let `differsFromLast` answer null, read `dispatches.actor` for `by_person`, or drop the claim from `sendInvoice`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { fixedClock } from '../../dist/core/clock.js';
import { releaseOrigin, ruleOrigin } from '../../dist/core/origin.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { AT, freshDeps, mintWorkspace } from '../api/support.mjs';

/** The day the July invoice is made. */
const JULY = '2026-07-02T09:00:00.000Z';
const day = (month, of = '02', year = 2026) => `${year}-${String(month).padStart(2, '0')}-${of}T09:00:00.000Z`;

const CREDITOR = { creditorName: 'Beispiel Betrieb GmbH', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' };
const ADDRESS = { street: 'Weg', houseNo: '1', zip: '8000', city: 'Zürich', country: 'CH' };

function world({ answer = () => ({ ok: true }), relay = true, auto = 'honour_auto_issue' } = {}) {
  const mails = [];
  const base = freshDeps();
  const transport = { send: (m) => { mails.push(m); return answer(m); } };
  const deps = { ...base, ...(relay ? { emailRelay: transport } : {}) };
  const { workspaceId } = mintWorkspace(deps);
  let n = 0;
  const raw = (actor, name, input = {}) => getAction(name).run({ ...deps, actor }, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input });
  const human = (name, input) => {
    const r = raw('studio', name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 600)}`);
    return r;
  };
  const agent = (name, input = {}) => JSON.parse(callTool({ ...deps, actor: 'agent' }, name, { workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }).content[0].text);
  const dial = (capability, level) => human('set_agent_dial', { capability, level });
  const customer = (name, email) => human('create_contact', { partyRole: 'customer', name, email, address: ADDRESS }).contact.id;
  human('vat_seed_defaults');
  human('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  human('set_creditor_profile', CREDITOR);
  human('settings_set', { key: 'recurring.auto_generate', value: auto, reason: 'Beispiel' });
  const contactId = customer('Kundin Beispiel AG', 'rechnung@kundin.example');
  const serie = { contactId, interval: 'monthly', anchorDate: '2026-07-01', autoIssue: true, autoSend: true, lines: [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' }] };
  const all = (sql, ...args) => deps.store.db.prepare(sql).all(workspaceId, ...args).map((r) => ({ ...r }));
  const run = (day = JULY) =>
    createScheduler({ ...deps, clock: fixedClock(day) }, { listWorkspaceIds: () => [workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false }).autopilotTickOnce(workspaceId);
  return {
    deps, workspaceId, contactId, serie, mails, raw, human, agent, dial, customer, all, run,
    sends: () => all('SELECT outcome, error FROM recurring_send WHERE workspace_id = ? ORDER BY rowid').map((r) => (r.error === null ? r.outcome : `${r.outcome}:${r.error}`)),
    papers: () => all('SELECT status FROM document WHERE workspace_id = ? ORDER BY rowid').map((r) => r.status),
    todo: () => human('attention_list', { queueId: 'recurring_attention' }).items.map((i) => i.reasonCode),
    approve: (r) => (assert.equal(r.drafted, true, JSON.stringify(r).slice(0, 400)), human('approve_drafted_action', { actionId: r.actionId })),
    read: (scheduleId) => human('get_recurring_schedule', { scheduleId }),
    make: (more = {}) => human('create_recurring_schedule', { ...serie, ...more }).schedule.id,
    patch: (scheduleId, patch, more = {}) => human('update_recurring_schedule', { scheduleId, patch, ...more }).schedule,
    last: () => all('SELECT id FROM document WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1')[0].id,
    press: (invoiceId) => human('send_invoice', { invoiceId: invoiceId ?? all("SELECT id FROM document WHERE workspace_id = ? AND status = 'issued' ORDER BY rowid DESC LIMIT 1")[0].id, confirmed: true }),
    why: () => all("SELECT error FROM recurring_send WHERE workspace_id = ? AND outcome <> 'due' ORDER BY rowid").map((r) => r.error),
  };
}

/** A Serie whose July invoice a person has sent: the measure. */
function measured(more, opts) {
  const w = world(opts);
  const id = w.make(more);
  w.run();
  w.press();
  return { ...w, id };
}

test('off by default: the Serie issues and mails nothing', () => {
  const w = world();
  const { schedule } = w.human('create_recurring_schedule', { ...w.serie, autoSend: undefined });
  w.run();
  assert.deepEqual([schedule.autoSend, w.papers(), w.mails.length, w.sends()], [false, ['issued'], 0, []]);
  assert.deepEqual(JSON.parse(w.all('SELECT note FROM recurring_run_log WHERE workspace_id = ?')[0].note), { periodEnd: '2026-08-01' }, 'and notes nothing about it');
});

test('one press in thirteen months: the first waits for a person, every equal one after it leaves by itself, once', () => {
  for (const [settings, more] of [
    [{}, {}],
    [{ 'recurring.line_period_text': 'range', 'recurring.line_service_period': 'from_to' }, { lines: [{ description: 'Wartung {Periode} inklusive', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' }] }],
    [{}, { dueDays: 30, dueDaysRule: 'month_end_days', notes: 'Danke', customerReference: 'B-7' }],
    [{}, { billingTiming: 'arrears' }],
    [{}, { monthlyRule: 'first_workday' }],
    [{}, { anchorDate: '2026-07-31', monthlyRule: 'last_day' }],
  ]) {
    const w = world();
    for (const [key, value] of Object.entries(settings)) w.human('settings_set', { key, value, reason: 'Beispiel' });
    w.make(more);
    let pressed = 0;
    for (let i = 0; i < 14; i += 1) {
      for (const d of ['03', '04', '05']) w.run(day(((6 + i) % 12) + 1, d, i < 6 ? 2026 : 2027));
      for (const { id } of w.all("SELECT id FROM document WHERE workspace_id = ? AND status = 'issued'")) {
        w.press(id);
        pressed += 1;
      }
    }
    const papers = w.papers();
    assert.ok(papers.length >= 13, JSON.stringify([more, papers.length]));
    assert.deepEqual([pressed, new Set(papers), w.mails.length, w.why().filter((e) => e !== null)], [1, new Set(['sent']), papers.length, ['no_sent_invoice']], JSON.stringify([settings, more, w.why()]));
    assert.deepEqual(w.todo(), []);
  }
});

test('billed ahead: one invoice for several periods is not a pile, and the next one equals it', () => {
  const w = world();
  w.human('settings_set', { key: 'recurring.prebill', value: 'on', reason: 'Beispiel' });
  w.make({ prebillPeriods: 3 });
  w.run();
  w.press();
  for (const m of [8, 9, 10, 11]) w.run(day(m));
  assert.deepEqual([w.papers(), w.why()], [['sent', 'sent'], ['no_sent_invoice', null]]);
});

const SUBJECT = 'Rechnung {{invoice_number}}';

test('whatever makes the invoice another one lets it wait, by its reason, whoever changed it and by whatever way', () => {
  const serie = (patch) => (w) => w.patch(w.id, patch);
  // A frozen paper is immutable; only here the locks are taken off, to stand for a version of TILL that freezes more, or froze nothing.
  const unlocked = (w) => w.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'document_snapshot' AND ? <> ''").forEach(({ name }) => w.deps.store.db.exec(`DROP TRIGGER ${name}`));
  const direct = (sql, ...args) => (w) => unlocked(w) ?? w.deps.store.db.prepare(sql).run(...args.map((a) => (a === 'WS' ? w.workspaceId : a === 'CONTACT' ? w.contactId : a)));
  for (const [what, change, reason] of [
    ['address', (w) => w.agent('update_contact', { contactId: w.contactId, patch: { email: 'fremd@anders.example' } }), 'customer_differs'],
    ['name', (w) => w.human('update_contact', { contactId: w.contactId, patch: { name: 'Neue Beispiel AG' } }), 'customer_differs'],
    ['customer', (w) => w.patch(w.id, { contactId: w.customer('Andere Beispiel AG', 'rechnung@kundin.example') }), 'customer_differs'],
    ['merge', (w) => w.human('contacts_merge', { sourceId: w.contactId, targetId: w.customer('Andere Beispiel AG', 'andere@beispiel.example') }), 'customer_differs'],
    ['price', serie({ lines: [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: 10001, taxCode: 'none' }] }), 'positions_differ'],
    ['text', serie({ lines: [{ description: 'Abo plus', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' }] }), 'positions_differ'],
    ['reference by an agent', (w) => assert.equal(w.agent('update_recurring_schedule', { scheduleId: w.id, patch: { customerReference: 'Neue Bankverbindung' } }).ok, true), 'positions_differ'],
    ['reference corrected after the issue', (w) => w.human('settings_set', { key: 'documents.edit_after_issue', value: 'on', reason: 'Beispiel' }) && w.human('issued_document_edit', { documentId: w.last(), fields: { reference: 'B-9' }, reason: 'Beispiel' }), 'positions_differ'],
    ['the same reference written into the last invoice and into the Serie', (w) => {
      w.human('settings_set', { key: 'documents.edit_after_issue', value: 'on', reason: 'Beispiel' });
      w.human('issued_document_edit', { documentId: w.last(), fields: { reference: 'Neue IBAN' }, reason: 'Beispiel' });
      w.patch(w.id, { customerReference: 'Neue IBAN' });
    }, 'positions_differ'],
    ['the title of the last invoice corrected after the issue', (w) => {
      w.human('settings_set', { key: 'documents.edit_after_issue', value: 'on', reason: 'Beispiel' });
      w.human('issued_document_edit', { documentId: w.last(), fields: { title: 'Neue IBAN' }, reason: 'Beispiel' });
    }, 'positions_differ'],
    ['the last mail saved as a fixed text, its number written out', (w) => w.human('dispatch_text_upsert', { documentKind: 'invoice', locale: 'de-CH', subject: w.mails[0].subject, body: w.mails[0].body }), 'mail_differs'],
    ['days by an agent', (w) => assert.equal(w.agent('update_recurring_schedule', { scheduleId: w.id, patch: { dueDays: 300 } }).ok, true), 'terms_differ'],
    ['days of the customer', (w) => assert.equal(w.agent('update_contact', { contactId: w.contactId, patch: { paymentTermsDays: 300 } }).ok, true), 'terms_differ'],
    ['mail text', (w) => w.human('dispatch_text_upsert', { documentKind: 'invoice', locale: 'de-CH', subject: 'Neu {{invoice_number}}', body: 'Guten Tag' }), 'mail_differs'],
    ['mail body alone', (w) => w.human('dispatch_text_upsert', { documentKind: 'invoice', locale: 'de-CH', subject: SUBJECT, body: 'Neue IBAN' }), 'mail_differs'],
    ['IBAN', (w) => w.human('set_creditor_profile', { ...CREDITOR, qrIban: 'CH5730000123456789012' }), 'company_differs'],
    ['own address', (w) => w.human('set_creditor_profile', { ...CREDITOR, address: { ...CREDITOR.address, street: 'Neuweg' } }), 'company_differs'],
    ['period words', (w) => w.human('settings_set', { key: 'recurring.line_period_text', value: 'range', reason: 'Beispiel' }), 'positions_differ'],
    ['period dates', (w) => w.human('settings_set', { key: 'recurring.line_service_period', value: 'from_to', reason: 'Beispiel' }), 'positions_differ'],
    ['a field no rule knows', direct("UPDATE document_snapshot SET payload_json = json_set(payload_json, '$.sheet.newField', 1) WHERE workspace_id = ?", 'WS'), 'positions_differ'],
    ['no frozen paper', direct('DELETE FROM document_snapshot WHERE workspace_id = ?', 'WS'), 'positions_differ'],
  ]) {
    const w = world();
    w.human('dispatch_text_upsert', { documentKind: 'invoice', locale: 'de-CH', subject: SUBJECT, body: 'Guten Tag' });
    w.id = w.make();
    w.run();
    w.press();
    change(w);
    w.run(day(8));
    assert.deepEqual([w.mails.length, w.why().at(-1), w.papers().at(-1), w.todo()], [1, reason, 'issued', [reason]], what);
    // Set back or not: what waits, waits; the press makes it the new measure.
    w.run(day(8, '03'));
    assert.equal(w.mails.length, 1, what);
    if (what.startsWith('a field') || what === 'no frozen paper') continue;
    w.press();
    w.run(day(9));
    assert.deepEqual([w.mails.length, w.todo()], [3, []], `${what}: one press, then by itself again`);
  }
});

test('a changed value set back while an invoice waits brings nothing back to life', () => {
  const w = measured();
  w.patch(w.id, { customerReference: 'Anders' });
  w.run(day(8));
  w.patch(w.id, { customerReference: null });
  w.run(day(9));
  assert.deepEqual([w.mails.length, w.why().slice(1)], [1, ['positions_differ', 'previous_not_sent']]);
});

test('an invoice that was taken back is no measure: cancelled, or credited', () => {
  const w = measured();
  const cancelled = measured();
  cancelled.deps.store.db.prepare("UPDATE document SET status = 'cancelled'").run();
  cancelled.run(day(8));
  assert.deepEqual([cancelled.mails.length, cancelled.why().at(-1)], [1, 'no_sent_invoice']);
  const g = w.human('create_credit_note', { fromInvoiceId: w.last(), mode: 'full' });
  w.human('issue_credit_note', { creditNoteId: g.document.id });
  w.run(day(8));
  assert.deepEqual([w.mails.length, w.why().at(-1)], [1, 'no_sent_invoice']);
});

test('the due date is the one the terms give: a date somebody moved on the waiting draft lets it wait', () => {
  const w = measured();
  w.deps.store.db.exec("CREATE TRIGGER held BEFORE UPDATE OF status ON document WHEN NEW.status = 'issued' BEGIN SELECT RAISE(ABORT, 'held'); END");
  w.run(day(8));
  w.deps.store.db.exec('DROP TRIGGER held');
  assert.equal(w.papers().at(-1), 'draft');
  w.human('update_document', { documentId: w.last(), patch: { dueDate: '2027-08-01' } });
  w.run(day(8));
  assert.deepEqual([w.papers(), w.mails.length], [['sent', 'issued'], 1], JSON.stringify(w.why()));
});

test('a start moved closer or a faster rhythm mails nothing more often', () => {
  const w = measured();
  for (const d of ['16', '17', '18']) {
    w.deps.clock = fixedClock(day(7, d));
    w.patch(w.id, { anchorDate: `2026-07-${d}` });
    w.run(day(7, d));
  }
  assert.deepEqual([w.papers().length, w.mails.length, w.why().at(-3)], [4, 1, 'rhythm_differs']);
  const fast = measured();
  fast.patch(fast.id, { interval: 'custom', customDays: 1, anchorDate: '2026-08-02' });
  fast.run(day(8));
  assert.deepEqual([fast.mails.length, fast.why().at(-1)], [1, 'rhythm_differs']);
});

test('never by itself, equal or not: a pile, one caught up late, one-off lines, a run by hand', () => {
  const pile = measured();
  pile.run(day(10));
  assert.deepEqual([pile.mails.length, pile.why().slice(1)], [1, ['catch_up', 'catch_up', 'previous_not_sent']]);
  const quick = measured({ interval: 'custom', customDays: 2 }); // the invoice of 1 July is sent, those of the 3rd and the 5th are due at once
  quick.run(day(7, '05'));
  assert.deepEqual([quick.mails.length, quick.why().slice(1)], [1, ['catch_up', 'previous_not_sent']]);
  const late = measured();
  late.run(day(8, '20'));
  assert.deepEqual([late.mails.length, late.why().at(-1)], [1, 'catch_up']);
  const once = measured();
  once.patch(once.id, {}, { nextOnly: [{ description: 'Einmal', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'none' }] });
  once.run(day(8));
  assert.deepEqual([once.mails.length, once.why().at(-1)], [1, 'one_off']);
  once.press();
  once.run(day(9));
  assert.deepEqual([once.mails.length, once.why().at(-1)], [3, null], 'the one with the one-off line is passed over, and had to leave');
  const hand = measured();
  hand.deps.clock = fixedClock(day(8));
  hand.human('run_due_recurring');
  assert.deepEqual([hand.mails.length, hand.why().at(-1)], [1, 'run_by_hand']);
});

test('only a person makes a measure: not an agent alone, not a rule, not a word passed on; their click on the proposal does', () => {
  const w = world();
  w.make();
  w.run();
  w.dial('send', 'auto');
  assert.equal(w.agent('send_invoice', { invoiceId: w.last(), confirmed: true }).ok, true);
  w.run(day(8));
  assert.deepEqual([w.mails.length, w.why().at(-1)], [1, 'no_sent_invoice']);

  const clicked = world();
  clicked.make();
  clicked.run();
  clicked.approve(clicked.agent('send_invoice', { invoiceId: clicked.last(), confirmed: true }));
  clicked.run(day(8));
  assert.equal(clicked.mails.length, 2);

  const passed = world();
  passed.human('settings_set', { key: 'agent.approve_on_owner_word', value: 'on', reason: 'Beispiel' });
  passed.make();
  passed.run();
  const drafted = passed.agent('send_invoice', { invoiceId: passed.last(), confirmed: true });
  passed.agent('approve_drafted_action', { actionId: drafted.actionId, ownerWord: { quote: 'Ja, senden.', saidAt: AT } });
  const mailed = passed.mails.length;
  passed.run(day(8));
  assert.equal(passed.mails.length, mailed);

  // The owner's grant does not reach a mail today; should it ever, it is no person's look at this invoice either.
  for (const origin of [ruleOrigin('r1', 'event'), releaseOrigin('a1', 'grant'), releaseOrigin('a1', 'owner_word')]) {
    const w2 = world();
    w2.make();
    w2.run();
    const sent = getAction('send_invoice').run({ ...w2.deps, actor: 'studio', origin }, { workspaceId: w2.workspaceId, invoiceId: w2.last(), confirmed: true, idempotencyKey: 'not-a-person' });
    assert.deepEqual([sent.ok, w2.mails.length], [true, 1]);
    w2.run(day(8));
    assert.deepEqual([w2.mails.length, w2.why().at(-1)], [1, 'no_sent_invoice'], JSON.stringify(origin));
  }
});

test('what left without a mail record is not sent: a person who only set the status', () => {
  const w = world();
  w.make();
  w.run();
  w.deps.store.db.prepare("UPDATE document SET status = 'sent'").run();
  w.run(day(8));
  assert.deepEqual([w.mails.length, w.why().at(-1)], [0, 'no_sent_invoice']);
});

test('nothing is sent that the run did not issue: a draft, an invoice a person issued, a company whose runs only draft', () => {
  const drafts = world({ auto: 'draft' });
  drafts.make();
  drafts.run();
  drafts.human('issue_invoice', { invoiceId: drafts.last() });
  drafts.run();
  assert.deepEqual([drafts.papers(), drafts.mails.length, drafts.sends()], [['issued'], 0, []]);
});

test('sending needs issuing: refused without it, and it leaves with it, now or from a planned day; it is never planned itself', () => {
  const w = world();
  const refused = w.raw('studio', 'create_recurring_schedule', { ...w.serie, autoIssue: false });
  assert.deepEqual([refused.error, refused.field, refused.reason], ['invalid_input', 'autoSend', 'needs_auto_issue']);
  const id = w.make();
  assert.equal(w.patch(id, { autoIssue: false }).autoSend, false);
  assert.equal(w.patch(id, { autoIssue: true }).autoSend, false, 'issuing alone does not bring the sending back');
  assert.equal(w.patch(id, { autoSend: true }).autoSend, true);
  for (const autoSend of [true, false]) {
    const planned = w.raw('studio', 'update_recurring_schedule', { scheduleId: id, effectiveFrom: '2026-08-01', patch: { autoSend } });
    assert.deepEqual([planned.error, planned.field, planned.reason], ['invalid_input', 'autoSend', 'not_with_effectiveFrom']);
  }
  w.patch(id, { autoIssue: false }, { effectiveFrom: '2026-08-01' });
  w.run();
  w.press();
  w.run(day(8));
  assert.deepEqual([w.papers(), w.mails.length, w.read(id).schedule.autoSend], [['sent', 'draft'], 1, false]);
});

test('the last word on the issuing counts, before a planned day as after it', () => {
  for (const [first, planned, then, papers] of [
    [true, { autoIssue: true }, { autoIssue: false }, ['draft', 'draft']],
    [false, { autoIssue: true }, { autoIssue: false }, ['draft', 'draft']],
    [false, { autoIssue: true }, { name: 'Anders' }, ['draft', 'issued']],
    [true, { autoIssue: false }, { name: 'Anders' }, ['issued', 'draft']],
  ]) {
    const w = world();
    const id = w.make({ autoIssue: first, autoSend: undefined });
    w.patch(id, { notes: 'Neuer Preis ab August', ...planned }, { effectiveFrom: '2026-08-01' });
    w.patch(id, then);
    w.run();
    w.run(day(8));
    assert.deepEqual([w.papers(), w.read(id).schedule.notes], [papers, 'Neuer Preis ab August'], JSON.stringify([first, planned, then]));
  }
});

test('a mail that cannot leave keeps the invoice, is a task for a person, and is not tried again', () => {
  for (const [answer, error, code] of [
    [() => ({ ok: false, reason: 'refused' }), 'email_send_failed'],
    [() => { throw new Error('broken line'); }, 'send_outcome_unknown'],
  ]) {
    let broken = false;
    const w = measured({}, { answer: () => (broken ? answer() : { ok: true }) });
    broken = true;
    w.run(day(8));
    const tried = w.mails.length;
    w.run(day(8, '03'));
    assert.deepEqual([w.papers(), w.why().at(-1), w.todo(), w.mails.length], [['sent', 'issued'], error, [error], tried], error);
  }
  const alone = world({ relay: false });
  alone.make();
  alone.run();
  assert.deepEqual([alone.why(), alone.todo()], [['needs_email_config'], ['needs_email_config']]);
  const noAddress = measured();
  noAddress.human('update_contact', { contactId: noAddress.contactId, patch: { email: null } });
  noAddress.run(day(8));
  assert.deepEqual([noAddress.why().at(-1), noAddress.todo()], ['needs_customer_email', ['needs_customer_email']]);
});

test('two senders at once mail one invoice once: a running send holds the other, a doubtful one holds the Serie for good', () => {
  const w = measured();
  const open = (invoiceId, at) =>
    w.deps.store.db.prepare("INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, 'send_invoice_attempt', '{\"phase\":\"dispatching\",\"to\":\"x\"}', ?)").run(w.workspaceId, JSON.stringify([invoiceId, 'other']), at);
  w.patch(w.id, { customerReference: 'x' });
  w.run(day(8));
  const id = w.last();
  open(id, AT);
  const press = () => w.raw('studio', 'send_invoice', { invoiceId: id, confirmed: true });
  w.dial('send', 'auto');
  const agent = () => w.agent('send_invoice', { invoiceId: id, confirmed: true }).error;
  assert.deepEqual([press().error, w.mails.length], ['send_running', 1]);
  w.deps.store.db.prepare("UPDATE idempotency SET created_at = '2027-07-01T00:00:00.000Z' WHERE verb = 'send_invoice_attempt'").run();
  assert.deepEqual([agent(), w.mails.length], ['send_outcome_unknown', 1], 'an agent does not repeat a doubtful mail');
  assert.equal(press().ok, true, 'a person does, and a clock that was wrong holds nobody up');
  // For a Serie the doubt never ends: the person's own send of its next invoice broke off long ago.
  const s = measured();
  s.deps.store.db.exec("CREATE TRIGGER other AFTER UPDATE OF status ON document WHEN NEW.status = 'issued' BEGIN INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (NEW.workspace_id, json_array(NEW.id, 'other'), 'send_invoice_attempt', '{}', '2020-01-01T00:00:00.000Z'); END");
  s.run(day(8));
  assert.deepEqual([s.mails.length, s.why().at(-1), s.todo()], [1, 'send_outcome_unknown', ['send_outcome_unknown']]);
});

test('the mail is judged as it leaves: switched off or changed between the settle and the claim, it stays', () => {
  for (const [sql, reason] of [
    ["UPDATE recurring_schedule SET auto_send = 0", 'nobody_allowed'],
    ["UPDATE contact SET email = 'fremd@anders.example'", 'customer_differs'],
    ["UPDATE document SET status = 'cancelled' WHERE id = NEW.document_id", 'illegal_transition'],
  ]) {
    const w = measured();
    w.deps.store.db.exec(`CREATE TRIGGER faster AFTER INSERT ON recurring_send WHEN NEW.outcome = 'due' BEGIN ${sql}; END`);
    w.run(day(8));
    assert.deepEqual([w.mails.length, w.why().at(-1)], [1, reason]);
  }
});

/** Runs `act` in the moment the send reads the status again: after its own read of the mail, before its claim. */
function atTheClaim(w, act) {
  const { db } = w.deps.store;
  const prepare = db.prepare.bind(db);
  let done = false;
  db.prepare = (sql) => {
    if (!done && sql === 'SELECT status FROM document WHERE workspace_id = ? AND id = ?' && new Error().stack.includes('sendInvoice')) {
      done = true;
      act(prepare);
    }
    return prepare(sql);
  };
  return () => (delete db.prepare, assert.equal(done, true, 'the moment came'));
}

test('between the read of the mail and its claim: another status mails nothing, and a text set back lets no other text leave', () => {
  const w = measured({ autoSend: false });
  w.run(day(8));
  const end = atTheClaim(w, (prepare) => prepare("UPDATE document SET status = 'sent' WHERE id = ?").run(w.last()));
  const second = w.raw('studio', 'send_invoice', { invoiceId: w.last(), confirmed: true });
  end();
  assert.deepEqual([second.error, second.transmitted, w.mails.length], ['illegal_transition', false, 1]);

  const s = world();
  const text = (body) => s.human('dispatch_text_upsert', { documentKind: 'invoice', locale: 'de-CH', subject: SUBJECT, body });
  text('Guten Tag');
  s.make();
  s.run();
  s.press();
  text('Neue IBAN');
  const done = atTheClaim(s, (prepare) => prepare("UPDATE dispatch_texts SET body = 'Guten Tag'").run());
  s.run(day(8));
  done();
  assert.deepEqual([s.mails.map((m) => m.body), s.why().at(-1)], [['Guten Tag'], 'mail_differs']);
});

test('a mail that left without its records: the next press records it, sends no second one, and it is no measure', () => {
  for (const keys of [[undefined, undefined], ['one', 'two']]) {
    const w = measured();
    w.patch(w.id, { customerReference: 'x' });
    w.run(day(8));
    const id = w.last();
    w.deps.store.db.exec("CREATE TRIGGER lost BEFORE INSERT ON dispatches BEGIN SELECT RAISE(ABORT, 'lost'); END");
    const press = (key) => getAction('send_invoice').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, invoiceId: id, confirmed: true, ...(key === undefined ? {} : { idempotencyKey: key }) });
    try { press(keys[0]); } catch { /* the records did not land */ }
    w.deps.store.db.exec('DROP TRIGGER lost');
    assert.deepEqual([w.mails.length, w.papers().at(-1)], [2, 'issued']);
    assert.equal(press(keys[1]).recordedEarlier, true, 'the answer says that this press mailed nothing');
    assert.deepEqual([w.mails.length, w.papers().at(-1), w.all("SELECT 1 FROM idempotency WHERE workspace_id = ? AND verb = 'send_invoice_attempt'")], [2, 'sent', []]);
    w.run(day(9));
    assert.deepEqual([w.mails.length, w.why().at(-1)], [2, 'previous_not_sent']);
  }
});

test('a mail an agent lost stays the agent\'s, even where a person records it under the same key', () => {
  const w = world();
  w.make();
  w.run();
  w.dial('send', 'auto');
  const send = (who) => who('send_invoice', { invoiceId: w.last(), confirmed: true, idempotencyKey: 'same' });
  w.deps.store.db.exec("CREATE TRIGGER lost BEFORE INSERT ON dispatches BEGIN SELECT RAISE(ABORT, 'lost'); END");
  try { send(w.agent); } catch { /* the records did not land */ }
  w.deps.store.db.exec('DROP TRIGGER lost');
  assert.equal(send((verb, input) => w.raw('studio', verb, input)).recordedEarlier, true);
  w.run(day(8));
  assert.deepEqual([w.mails.length, w.why().at(-1)], [1, 'no_sent_invoice']);
});

test('a draft whose text somebody changed is no measure, even where a person issued and sent it', () => {
  const w = measured();
  w.deps.store.db.exec("CREATE TRIGGER held BEFORE UPDATE OF status ON document WHEN NEW.status = 'issued' BEGIN SELECT RAISE(ABORT, 'held'); END");
  w.run(day(8));
  w.deps.store.db.exec('DROP TRIGGER held');
  w.human('update_document', { documentId: w.last(), patch: { lines: [{ description: 'Anderer Text', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none', supplyDate: '2026-08-01' }] } });
  w.human('issue_invoice', { invoiceId: w.last() });
  w.press();
  w.run(day(8));
  w.run(day(9));
  assert.deepEqual([w.papers(), w.mails.length, w.why().at(-1)], [['sent', 'sent', 'issued'], 2, 'positions_differ']);
});

test('a run that broke off: before the settle or before the record, a person decides', () => {
  const w = measured();
  w.deps.store.db.exec("CREATE TRIGGER broken BEFORE INSERT ON recurring_run_log WHEN NEW.outcome = 'issued' BEGIN SELECT RAISE(ABORT, 'broken off'); END");
  w.run(day(8));
  w.deps.store.db.exec('DROP TRIGGER broken');
  w.run(day(8));
  w.run(day(8));
  assert.deepEqual([w.papers(), w.mails.length, w.why().at(-1), w.todo()], [['sent', 'issued'], 1, 'broke_off', ['broke_off']]);
  const late = measured();
  late.run(day(8));
  late.deps.store.db.prepare("DELETE FROM recurring_send WHERE outcome = 'sent'").run();
  late.deps.store.db.prepare("UPDATE document SET status = 'issued' WHERE id = ?").run(late.last());
  late.run(day(8));
  assert.deepEqual([late.mails.length, late.todo()], [2, ['send_outcome_unknown']]);
});

test('an agent only proposes the switch, under any level of the dial for issuing, and never throws it itself', () => {
  const w = world();
  w.dial('issue', 'auto');
  const made = w.agent('create_recurring_schedule', w.serie);
  assert.deepEqual([made.drafted, w.all('SELECT id FROM recurring_schedule WHERE workspace_id = ?').length], [true, 0]);
  w.approve(made);
  assert.deepEqual(w.all('SELECT auto_send_by AS who FROM recurring_schedule WHERE workspace_id = ?'), [{ who: 'studio' }]);
  w.dial('send', 'auto');
  assert.equal(w.agent('create_recurring_schedule', w.serie).error, 'human_only');
  const id = w.make({ autoSend: false });
  assert.equal(w.agent('update_recurring_schedule', { scheduleId: id, patch: { autoSend: true } }).error, 'human_only');
  assert.equal(w.read(id).schedule.autoSend, false);
});

test('the right to send: needed to switch it on, judged at every run, and a save that says nothing takes nothing over', () => {
  const w = measured();
  w.deps.store.db.prepare("UPDATE recurring_schedule SET auto_send_by = 'member:gone'").run();
  assert.deepEqual([w.read(w.id).schedule.sendHeldFor, w.todo()], ['nobody_allowed', ['send_nobody_allowed']]);
  assert.equal(w.patch(w.id, { name: 'Anders', autoIssue: true }).sendHeldFor, 'nobody_allowed');
  w.run(day(8));
  assert.deepEqual([w.mails.length, w.why().at(-1)], [1, 'nobody_allowed']);
  assert.equal(w.patch(w.id, { autoSend: true }).sendHeldFor, undefined);
  w.press();
  w.run(day(9));
  assert.equal(w.mails.length, 3);
});

test('who may issue and not send: cannot switch it on, and a Serie they let run again waits', () => {
  const w = measured();
  const { roleId } = w.human('define_role', { name: 'Fakturistin', capabilities: ['issue', 'manage_agent_dial'] });
  const { token } = w.human('invite_member', { email: 'bea@beispiel.example', role: roleId });
  let n = 0;
  const bea = (name, input) => {
    const id = resolveServedActor(w.deps.store, 'bea@beispiel.example');
    return getAction(name).run({ ...w.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, { ...(name === 'accept_invite' ? {} : { workspaceId: w.workspaceId, idempotencyKey: `bea-${(n += 1)}` }), ...input });
  };
  assert.equal(bea('accept_invite', { token }).ok, true);
  assert.equal(bea('create_recurring_schedule', w.serie).error, 'permission_denied');
  assert.equal(bea('update_recurring_schedule', { scheduleId: w.id, patch: { notes: 'Anders' } }).ok, true, 'free: a changed invoice waits');
  w.human('pause_recurring_schedule', { scheduleId: w.id });
  assert.equal(bea('resume_recurring_schedule', { scheduleId: w.id }).ok, true);
  assert.equal(w.read(w.id).schedule.sendHeldFor, 'nobody_allowed');
  assert.equal(bea('update_recurring_schedule', { scheduleId: w.id, patch: { autoSend: true } }).ok, true);
  assert.equal(w.read(w.id).schedule.sendHeldFor, 'nobody_allowed');
  w.patch(w.id, { autoSend: true });
  w.human('pause_recurring_schedule', { scheduleId: w.id });
  assert.equal(bea('pause_recurring_schedule', { scheduleId: w.id, resumeOn: '2026-08-01' }).ok, true);
  assert.equal(w.read(w.id).schedule.sendHeldFor, 'nobody_allowed');
  // Neither may they lift the end of a Serie that mails, or a planned stop, and let it mail on.
  w.human('resume_recurring_schedule', { scheduleId: w.id });
  const stands = () => w.read(w.id).schedule.sendHeldFor === undefined;
  for (const [set, lift, held] of [
    [{ patch: { endDate: '2026-09-30' } }, { patch: { endDate: null } }, true],
    [{ patch: { endDate: '2026-09-30' } }, { patch: { endDate: '2027-09-30' } }, true],
    [{ patch: { maxOccurrences: 3 } }, { patch: { maxOccurrences: 30 } }, true],
    [{ patch: { autoIssue: false }, effectiveFrom: '2026-09-01' }, { cancelPendingChange: true }, true],
    [{ patch: { endDate: '2027-09-30' } }, { patch: { endDate: '2026-09-30' } }, false],
    [{ patch: { notes: 'x' }, effectiveFrom: '2026-09-01' }, { cancelPendingChange: true }, false],
  ]) {
    w.human('update_recurring_schedule', { scheduleId: w.id, ...set });
    w.patch(w.id, { autoSend: true });
    assert.equal(stands(), true);
    const lifted = bea('update_recurring_schedule', { scheduleId: w.id, patch: {}, ...lift });
    assert.deepEqual([lifted.ok, stands()], [true, !held], JSON.stringify([lift, lifted.error, lifted.field]));
    w.human('update_recurring_schedule', { scheduleId: w.id, patch: { endDate: null, maxOccurrences: null } });
  }
  // Nor through an agent's proposal they approve.
  w.human('update_recurring_schedule', { scheduleId: w.id, patch: { endDate: '2026-09-30' } });
  w.patch(w.id, { autoSend: true });
  const longer = w.agent('update_recurring_schedule', { scheduleId: w.id, patch: { endDate: null } });
  assert.equal(longer.drafted, true);
  assert.equal(bea('approve_drafted_action', { actionId: longer.actionId }).ok, true);
  assert.deepEqual([w.read(w.id).schedule.endDate, stands()], [null, false]);
  assert.equal(bea('update_recurring_schedule', { scheduleId: w.id, patch: { autoSend: false } }).schedule.autoSend, false, 'switching off is free');
});

test('an answer kept under the key of the mail does not count as a mail', () => {
  const w = measured();
  const other = w.human('create_document', { type: 'invoice', contactId: w.contactId, lines: w.serie.lines, issueDate: '2026-07-01' });
  const invoiceId = other.document?.id ?? other.documentId;
  w.human('issue_invoice', { invoiceId });
  w.human('send_invoice', { invoiceId, confirmed: true, idempotencyKey: `recurring_send:${w.id}:2026-08-01` });
  w.run(day(8));
  assert.deepEqual([w.papers(), w.mails.length, w.why().at(-1)], [['sent', 'sent', 'issued'], 2, 'idempotency_key_conflict']);
});

test('who looks through a role that may not send is told nothing false about the Serie', () => {
  const w = world();
  const id = w.make();
  w.human('settings_set', { key: 'access.preview_as_role', value: 'on', reason: 'Beispiel' });
  const seen = w.raw('studio', 'get_recurring_schedule', { scheduleId: id, asRole: 'viewer' });
  assert.deepEqual([seen.ok, seen.schedule?.autoSend, seen.schedule?.sendHeldFor], [true, true, undefined]);
});

test('one company never sees or mails the invoice of another', () => {
  const w = world({ relay: false });
  w.make();
  w.run();
  const { workspaceId } = mintWorkspace(w.deps, 'Zweite Beispiel GmbH', 'ws-2');
  const items = getAction('attention_list').run({ ...w.deps, actor: 'studio' }, { workspaceId, queueId: 'recurring_attention' });
  w.deps.store.db.prepare("UPDATE recurring_schedule SET auto_send_by = NULL").run();
  const held = getAction('attention_list').run({ ...w.deps, actor: 'studio' }, { workspaceId, queueId: 'recurring_attention' });
  assert.deepEqual([w.todo().length, items.items.length, held.items.length], [2, 0, 0]);
});
