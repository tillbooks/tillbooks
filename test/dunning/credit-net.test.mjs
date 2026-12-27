/**
 * US-A15.20: money a late customer still has with us, before a reminder goes out (`dunning.net_credits`).
 *
 * The figures: an invoice over 640.00 due on 30.09.2026, a level-1 fee of 15.00, the run on 20.10.2026. Synthetic by
 * construction; everything through the registry, on the test's own clock.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { customerCreditsOf } from '../../dist/core/debtors/customerCredit.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function world(name, { fee = 1500, location = ':memory:' } = {}) {
  let now = '2026-09-01T08:00:00.000Z';
  let n = 0;
  const clock = { now: () => now };
  const store = new SqliteStore({ clock, location });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name, idempotencyKey: `${name}-ws` }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const raw = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input });
  const c = (verb, input) => must(raw(verb, input), verb);
  const read = (verb, input = {}) => must(getAction(verb).run(deps, { workspaceId, ...input }), verb);
  must(getAction('vat_seed_defaults').run(deps, { workspaceId }), 'vat_seed_defaults');
  must(getAction('set_vat_method').run(deps, { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(
    getAction('set_creditor_profile').run(deps, {
      workspaceId,
      creditorName: 'Treuhand Muster GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8001', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const customer = (label) =>
    c('create_contact', { partyRole: 'customer', name: label, address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' } }).contact.id;
  const base = { bookFee: fee > 0, feeMinor: fee, feeIncomeAccountId: fee > 0 ? acc('3600') : null, interestBp: 500, deadlineDays: 10, showInterest: false };
  c('set_dunning_config', { levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, ...base })) });
  const w = {
    deps, workspaceId, raw, c, read, acc, customer,
    db: store.db,
    setNow: (d) => (now = `${d}T08:00:00.000Z`),
    mode: (value) => c('settings_set', { key: 'dunning.net_credits', value, reason: 'Prüfung' }),
    invoice(contactId, minor, { dueDate = '2026-09-30', currency = 'CHF' } = {}) {
      const id = c('create_document', { type: 'invoice', contactId, currency, dueDate, lines: [{ description: 'Arbeit', unitPriceMinor: minor }] }).document.id;
      c('issue_invoice', { invoiceId: id });
      return id;
    },
    pay(contactId, minor, { direction = 'incoming', date = '2026-09-05', ...rest } = {}) {
      return raw('record_payment', { direction, date, amountMinor: minor, bankAccountId: acc('1020'), counterpartyKind: 'customer', counterpartyId: contactId, intent: 'post_payment', ...rest });
    },
    creditNote(invoiceId, extra = { mode: 'full' }) {
      const made = c('create_credit_note', { fromInvoiceId: invoiceId, ...extra });
      const id = made.creditNoteId ?? made.document.id;
      c('issue_credit_note', { creditNoteId: id });
      return id;
    },
    propose: (extra) => c('propose_dunning_run', extra),
    issue: (runId, extra) => raw('issue_dunning_run', { runId, confirmed: true, ...extra }),
    entries: () => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n,
  };
  w.kunde = customer('Kunde Synthetik AG');
  return w;
}

/** The marks of a run view, short: what is asked, free, prepaid, covered. */
const marks = (run) => run.debtors.flatMap((d) => d.credits.map((m) => [m.currency, m.askedMinor, m.creditMinor, m.prepaidMinor, m.covers]));
const left = (list) => list.map((m) => [m.currency, m.askedMinor, m.creditMinor]);

test('warn (the default): the run names what the customer has with us, and changes no figure, fee or letter', () => {
  const w = world('cn-warn');
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 65500), 'pay');
  w.setNow('2026-10-20');
  const run = w.propose();
  assert.deepEqual(marks(run), [['CHF', 65500, 65500, 0, true]]);
  assert.deepEqual([run.items.length, run.items[0].overdueMinor, run.items[0].feeMinor], [1, 64000, 1500]);
  assert.deepEqual(run.leftOut, []);
  const issued = must(w.issue(run.runId), 'issue');
  assert.deepEqual([issued.items[0].overdueMinor, issued.items[0].demandedFeeMinor], [64000, 1500]);

  // The mark is frozen at the issue: giving the money back afterwards does not change what stood there.
  must(w.pay(w.kunde, 65500, { direction: 'outgoing', date: '2026-10-20' }), 'back');
  assert.deepEqual(marks(w.read('get_dunning_run', { runId: run.runId })), [['CHF', 65500, 65500, 0, true]]);
});

test('ignore: no mark, and the same lines as warn', () => {
  const shape = (value) => {
    const w = world(`cn-same-${value}`);
    w.mode(value);
    w.invoice(w.kunde, 64000);
    must(w.pay(w.kunde, 99900), 'pay');
    w.setNow('2026-10-20');
    const run = must(w.issue(w.propose().runId), 'issue');
    return { items: run.items.map(({ id: _i, ...i }) => i), total: run.debtors[0].totalsByCurrency, credits: run.debtors[0].credits, entries: w.entries() };
  };
  const { credits: named, ...warn } = shape('warn');
  const { credits: none, ...ignore } = shape('ignore');
  assert.deepEqual(ignore, warn);
  assert.equal(named.length, 1);
  assert.deepEqual(none, []);
});

test('skip leaves a customer out only when the credit covers everything asked, the new fee included', () => {
  for (const [paid, out] of [[65500, true], [65499, false]]) {
    const w = world(`cn-skip-${paid}`);
    w.mode('skip');
    w.invoice(w.kunde, 64000);
    must(w.pay(w.kunde, paid), 'pay');
    w.setNow('2026-10-20');
    const run = w.propose();
    if (out) {
      assert.deepEqual([run.runId, run.reason], [null, 'credit_covers'], 'not «nothing overdue»');
      assert.deepEqual(left(run.leftOut), [['CHF', 65500, 65500]]);
      assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM dunning_run').get().n, 0);
    } else {
      assert.deepEqual(marks(run), [['CHF', 65500, 65499, 0, false]]);
    }
  }
});

test('one credit beside two invoices is counted once, and another customer is not touched', () => {
  const w = world('cn-two', { fee: 0 });
  w.mode('skip');
  const other = w.customer('Andere Synthetik AG');
  w.invoice(w.kunde, 40000);
  w.invoice(w.kunde, 30000);
  w.invoice(other, 20000);
  must(w.pay(w.kunde, 50000), 'pay');
  w.setNow('2026-10-20');
  const part = w.propose();
  assert.deepEqual(marks(part), [['CHF', 70000, 50000, 0, false]]);
  assert.equal(part.items.length, 3);
  w.c('discard_dunning_run', { runId: part.runId });

  must(w.pay(w.kunde, 20000), 'pay the rest');
  const rest = w.propose();
  assert.deepEqual(rest.items.map((i) => i.debtorId), [other]);
  assert.deepEqual(rest.leftOut.map((m) => [m.debtorName, m.documentIds.length]), [['Kunde Synthetik AG', 2]]);
  assert.deepEqual(w.read('get_dunning_run', { runId: rest.runId }).leftOut, rest.leftOut, 'the review finds them again');
  // A discarded proposal takes its rows with it.
  w.c('discard_dunning_run', { runId: rest.runId });
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM dunning_credit').get().n, 0);
});

test('money already handed back is not there any more', () => {
  const w = world('cn-back', { fee: 0 });
  w.mode('skip');
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 64000), 'pay');
  must(w.pay(w.kunde, 64000, { direction: 'outgoing', date: '2026-09-10' }), 'back');
  w.setNow('2026-10-20');
  const run = w.propose();
  assert.equal(run.items.length, 1);
  assert.deepEqual(marks(run), []);
});

test('the credit note of a paid invoice counts; one on an open invoice is already taken off', () => {
  const w = world('cn-note', { fee: 0 });
  const paid = w.invoice(w.kunde, 100000);
  must(w.pay(w.kunde, 100000, { allocations: [{ documentId: paid, amountMinor: 100000 }] }), 'pay');
  w.creditNote(paid);
  w.invoice(w.kunde, 64000);
  w.setNow('2026-10-20');
  assert.deepEqual(marks(w.propose()), [['CHF', 64000, 100000, 0, true]]);

  const v = world('cn-note-open', { fee: 0 });
  const open = v.invoice(v.kunde, 100000);
  v.creditNote(open);
  v.invoice(v.kunde, 64000);
  v.setNow('2026-10-20');
  const run = v.propose();
  assert.equal(run.items.length, 1, 'the credited invoice asks for nothing');
  assert.deepEqual(marks(run), [], 'and its credit note is used up on it');
});

test('a part-paid invoice credited in full: only the paid part is with us', () => {
  const w = world('cn-note-part', { fee: 0 });
  const first = w.invoice(w.kunde, 100000);
  must(w.pay(w.kunde, 30000, { allocations: [{ documentId: first, amountMinor: 30000 }] }), 'pay');
  w.creditNote(first);
  w.invoice(w.kunde, 64000);
  w.setNow('2026-10-20');
  assert.deepEqual(marks(w.propose()), [['CHF', 64000, 30000, 0, false]]);
});

test('a prepayment with its VAT booked is named apart and never counts as cover', () => {
  const w = world('cn-prepaid', { fee: 0 });
  w.mode('skip');
  w.c('settings_set', { key: 'bank.anzahlung_vat', value: true, reason: 'Prüfung' });
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 108100, { onAccountKind: 'anzahlung' }), 'prepayment');
  w.setNow('2026-10-20');
  const run = w.propose();
  assert.equal(run.items.length, 1);
  assert.deepEqual(marks(run), [['CHF', 64000, 0, 108100, false]]);
});

test('francs do not cover euros', () => {
  const w = world('cn-eur', { fee: 0 });
  w.mode('skip');
  w.c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-09-01', source: 'manual', method: 'daily', provenance: 'Prüfung' });
  w.invoice(w.kunde, 64000, { currency: 'EUR' });
  must(w.pay(w.kunde, 200000), 'pay');
  w.setNow('2026-10-20');
  const run = w.propose();
  assert.deepEqual([run.items.length, marks(run)], [1, []]);
});

test('money of a merged duplicate counts, also when the merge comes after the proposal', () => {
  const w = world('cn-merge', { fee: 0 });
  const twin = w.customer('Kunde Synthetik (doppelt)');
  w.invoice(w.kunde, 64000);
  must(w.pay(twin, 64000), 'pay');
  w.setNow('2026-10-20');
  const run = w.propose();
  assert.deepEqual(marks(run), []);
  w.c('contacts_merge', { sourceId: w.kunde, targetId: twin });
  assert.deepEqual(marks(w.read('get_dunning_run', { runId: run.runId })), [['CHF', 64000, 64000, 0, true]]);
});

test('money that arrives between the proposal and the issue: warn names it, skip takes the customer out', () => {
  const w = world('cn-late', { fee: 0 });
  w.mode('skip');
  const other = w.customer('Andere Synthetik AG');
  const mine = w.invoice(w.kunde, 64000);
  w.invoice(other, 20000);
  w.setNow('2026-10-20');
  const run = w.propose();
  assert.equal(run.items.length, 2);
  must(w.pay(w.kunde, 64000, { date: '2026-10-20' }), 'late');
  assert.equal(marks(w.read('get_dunning_run', { runId: run.runId }))[0][4], true, 'the review shows it before the issue');
  const issued = must(w.issue(run.runId), 'issue');
  assert.deepEqual(issued.items.map((i) => i.debtorId), [other]);
  assert.deepEqual(issued.droppedCredit, [mine]);
  assert.deepEqual(left(issued.leftOut), [['CHF', 64000, 64000]]);
  // The invoice took no level: it can be reminded later.
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM dunning_item WHERE document_id = ?").get(mine).n, 0);
});

test('an issue that leaves nobody says why, and books and issues nothing', () => {
  const w = world('cn-nobody');
  w.mode('skip');
  w.invoice(w.kunde, 64000);
  w.setNow('2026-10-20');
  const run = w.propose();
  must(w.pay(w.kunde, 70000, { date: '2026-10-20' }), 'late');
  const before = w.entries();
  const res = w.issue(run.runId);
  assert.deepEqual([res.ok, res.error, res.reason], [false, 'nothing_to_issue', 'credit_covers']);
  assert.deepEqual([w.entries(), w.read('get_dunning_run', { runId: run.runId }).status], [before, 'proposed']);
});

test('one run can take another value: audited, with its reason; a wrong value or a reason alone is refused', () => {
  const w = world('cn-override', { fee: 0 });
  w.mode('skip');
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 64000), 'pay');
  w.setNow('2026-10-20');
  assert.equal(w.raw('propose_dunning_run', { netCredits: 'sometimes' }).error, 'invalid_input');
  assert.equal(w.raw('propose_dunning_run', { overrideReason: 'nur so' }).error, 'invalid_input');
  const run = w.propose({ netCredits: 'warn', overrideReason: 'Der Kunde will es zurück' });
  assert.equal(run.items.length, 1);
  const issued = must(w.issue(run.runId, { netCredits: 'warn' }), 'issue');
  assert.deepEqual(marks(issued), [['CHF', 64000, 64000, 0, true]]);
  const audit = w.db.prepare("SELECT action FROM audit_log WHERE entity_id = ? AND action LIKE 'net_credits%'").all(run.runId).map((r) => r.action);
  assert.deepEqual(audit, ['net_credits_override_warn', 'net_credits_override_warn']);
  assert.deepEqual([run.netCreditsOverride.mode, run.netCreditsOverride.reason], ['warn', 'Der Kunde will es zurück']);
  assert.deepEqual(w.db.prepare("SELECT override_reason AS r FROM dunning_credit WHERE kind = 'override' ORDER BY rowid").all().map((r) => r.r), ['Der Kunde will es zurück', null]);
});

test('a replay answers the same and writes no second row; the written rows stand; another workspace is not seen (§H-TENANT)', () => {
  const w = world('cn-replay', { fee: 0 });
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 10000), 'pay');
  w.setNow('2026-10-20');
  const run = w.propose();
  const input = { runId: run.runId, confirmed: true, idempotencyKey: 'once' };
  const first = must(w.raw('issue_dunning_run', input), 'issue');
  assert.deepEqual(w.raw('issue_dunning_run', input), first);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM dunning_credit').get().n, 1);
  assert.throws(() => w.db.prepare('UPDATE dunning_credit SET credit_minor = 1').run(), /written once/);
  assert.throws(() => w.db.prepare('DELETE FROM dunning_credit').run(), /stands/);

  // The same row under another workspace id is no longer this run's.
  w.db.pragma('foreign_keys = OFF');
  w.db.exec('DROP TRIGGER dunning_credit_no_update');
  w.db.prepare("UPDATE dunning_credit SET workspace_id = 'ws-other'").run();
  assert.deepEqual(marks(w.read('get_dunning_run', { runId: run.runId })), []);
});

test('a paid reminder fee that was reversed later is money with us (an A16 row without a payment id)', () => {
  const w = world('cn-fee', { fee: 0 });
  const row = (over) => ({ kind: 'on_account', direction: 'incoming', documentId: null, paymentId: null, customerId: w.kunde, currency: 'CHF', openMinor: 0, dunningFeeMinor: 0, creditedDocumentId: null, creditedOpenMinor: 0, ...over });
  const ctx = { store: w.deps.store, workspaceId: w.workspaceId };
  const credits = customerCreditsOf(ctx, [row({ documentId: 'doc-1', openMinor: -1500 }), row({ customerId: null, openMinor: -900 })]);
  assert.deepEqual([...credits.values()], [{ customerId: w.kunde, currency: 'CHF', creditMinor: 1500, prepaidMinor: 0 }]);
});

test("an agent's waiting issue goes stale when the setting or, under skip, the customers left out change", () => {
  const w = world('cn-pin', { fee: 0 });
  w.invoice(w.kunde, 64000);
  w.setNow('2026-10-20');
  const run = w.propose();
  const ctx = { store: w.deps.store, workspaceId: w.workspaceId, clock: w.deps.clock };
  const pin = (payload = {}) => JSON.stringify(pinFor(ctx, 'issue_dunning_run', { runId: run.runId, ...payload }));
  const warn = pin();
  must(w.pay(w.kunde, 10000, { date: '2026-10-20' }), 'part');
  assert.equal(pin(), warn, 'under warn nobody leaves, so new money changes nothing the issue does');
  w.mode('skip');
  const skip = pin();
  assert.notEqual(skip, warn);
  must(w.pay(w.kunde, 10000, { date: '2026-10-20' }), 'part');
  assert.equal(pin(), skip, 'still not covered');
  must(w.pay(w.kunde, 44000, { date: '2026-10-20' }), 'rest');
  assert.notEqual(pin(), skip, 'now the customer would be left out');
  const own = pin({ netCredits: 'warn' });
  w.mode('warn');
  assert.equal(pin({ netCredits: 'warn' }), own, 'a call that names its own value reads no setting');
});

test("a run's own value names, hides or leaves out until its issue, whatever the setting says", () => {
  const made = (setting, own, paid) => {
    const w = world(`cn-own-${setting}-${own}-${paid}`, { fee: 0 });
    w.mode(setting);
    w.invoice(w.kunde, 64000);
    w.invoice(w.customer('Andere AG'), 20000);
    must(w.pay(w.kunde, paid), 'pay');
    w.setNow('2026-10-20');
    const run = w.propose({ netCredits: own });
    const issued = must(w.issue(run.runId), 'issue');
    return [marks(run), left(run.leftOut), marks(issued), issued.items.length];
  };
  const named = [['CHF', 64000, 10000, 0, false]];
  assert.deepEqual(made('ignore', 'warn', 10000), [named, [], named, 2]);
  assert.deepEqual(made('ignore', 'skip', 10000), [named, [], named, 2], 'a part of it is named under skip too');
  assert.deepEqual(made('ignore', 'skip', 64000), [[], [['CHF', 64000, 64000]], [], 1]);
  assert.deepEqual(made('warn', 'ignore', 10000), [[], [], [], 2]);
  assert.deepEqual(made('skip', 'ignore', 64000), [[], [], [], 2], 'the issue keeps the value of the run');
});

test('a one-time value that leaves everyone out is on record, once, although there is no run', () => {
  const w = world('cn-nobody', { fee: 0 });
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 64000), 'pay');
  w.setNow('2026-10-20');
  const input = { netCredits: 'skip', overrideReason: 'Weihnachten', idempotencyKey: 'once' };
  const first = w.c('propose_dunning_run', input);
  assert.deepEqual([first.runId, first.reason], [null, 'credit_covers']);
  assert.deepEqual(w.c('propose_dunning_run', input), first);
  assert.deepEqual(w.db.prepare('SELECT run_id, kind, override_mode, override_reason FROM dunning_credit').all().map((r) => ({ ...r })), [{ run_id: null, kind: 'override', override_mode: 'skip', override_reason: 'Weihnachten' }]);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'net_credits_override_skip'").get().n, 1);
  assert.throws(() => w.db.prepare('DELETE FROM dunning_credit').run(), /stands/);
});

test('a value for a day that already has its run changes nothing, and the answer says so', () => {
  const w = world('cn-existing', { fee: 0 });
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 64000), 'pay');
  w.setNow('2026-10-20');
  w.propose();
  const again = w.propose({ netCredits: 'skip' });
  assert.deepEqual([again.existing, again.netCreditsApplied, again.items.length, again.netCreditsOverride], [true, false, 1, null]);
  assert.equal('netCreditsApplied' in w.propose(), false);
});

/** Two open runs over one invoice of 640.00; the first is issued, so its line in the second is stale. */
function staleLine(name, { fee, mode }) {
  const w = world(name, { fee });
  w.mode(mode);
  w.invoice(w.kunde, 64000);
  w.invoice(w.kunde, 30000, { dueDate: '2026-10-05' });
  w.invoice(w.customer('Andere AG'), 20000, { dueDate: '2026-10-05' });
  w.setNow('2026-10-11');
  const first = w.propose();
  w.setNow('2026-10-16');
  const second = w.propose();
  must(w.issue(first.runId), 'issue the first');
  return { w, runId: second.runId };
}

test('a line another run issued asks for nothing: the review shows what the issue will write', () => {
  const { w, runId } = staleLine('cn-stale-warn', { fee: 1500, mode: 'warn' });
  must(w.pay(w.kunde, 40000, { date: '2026-10-16' }), 'pay');
  const review = marks(w.read('get_dunning_run', { runId }));
  assert.deepEqual(review, [['CHF', 31500, 40000, 0, true]]);
  assert.deepEqual(marks(must(w.issue(runId), 'issue')), review);
});

test("an agent's issue with a stale line goes stale when the credit now covers the rest", () => {
  const { w, runId } = staleLine('cn-stale-skip', { fee: 0, mode: 'skip' });
  const rest = (verb, input, actor) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor }).body;
  const drafted = rest('issue_dunning_run', { runId, idempotencyKey: 'agent' }, 'agent');
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  must(w.pay(w.kunde, 30000, { date: '2026-10-16' }), 'pay');
  const approved = rest('approve_drafted_action', { actionId: drafted.actionId }, 'studio');
  assert.equal(approved.error, 'vorschlag_stale', JSON.stringify(approved));
  assert.equal(w.read('get_dunning_run', { runId }).status, 'proposed');
});

test('two processes issue one run: the second is refused, and the mark, the fee and the issue stand once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-credit-net-'));
  try {
    const w = world('cn-race', { location: join(dir, 'book.db') });
    w.invoice(w.kunde, 64000);
    must(w.pay(w.kunde, 65500), 'pay');
    w.setNow('2026-10-20');
    const { runId } = w.propose();
    const other = new SqliteStore({ clock: w.deps.clock, location: join(dir, 'book.db') });
    const store = w.deps.store;
    const remember = store.rememberIdempotent.bind(store);
    let between = true;
    store.rememberIdempotent = (ws, key, scope, fn) => {
      if (between && scope === 'issue_dunning_run') {
        between = false;
        let n = 0;
        must(getAction('issue_dunning_run').run({ ...w.deps, store: other, ids: { next: (k) => `${k}_other_${(n += 1)}` } }, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'other' }), 'the other process');
      }
      return remember(ws, key, scope, fn);
    };
    const mine = w.issue(runId);
    assert.deepEqual([mine.ok, mine.error, mine.from], [false, 'illegal_transition', 'issued']);
    const count = (sql) => w.db.prepare(sql).get().n;
    assert.equal(count("SELECT COUNT(*) AS n FROM dunning_credit WHERE kind = 'named'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM journal_entry WHERE source = 'dunning'"), 1);
    other.db.close();
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an issued run keeps its marks when its customers are merged later, each with its own letter', () => {
  const w = world('cn-merged-later', { fee: 0 });
  const twin = w.customer('Kunde Synthetik (doppelt)');
  w.invoice(w.kunde, 64000);
  w.invoice(twin, 20000);
  must(w.pay(w.kunde, 10000), 'pay');
  must(w.pay(twin, 5000), 'pay');
  w.setNow('2026-10-20');
  const issued = must(w.issue(w.propose().runId), 'issue');
  const before = marks(issued);
  assert.equal(before.length, 2);
  w.c('contacts_merge', { sourceId: w.kunde, targetId: twin });
  assert.deepEqual(marks(w.read('get_dunning_run', { runId: issued.runId })), before);
});

test('a fee booked by an earlier reminder is part of what is asked', () => {
  for (const [paid, covers] of [[67000, true], [66999, false]]) {
    const w = world(`cn-second-${paid}`);
    w.invoice(w.kunde, 64000);
    w.setNow('2026-10-11');
    must(w.issue(w.propose().runId), 'first reminder');
    w.setNow('2026-11-20');
    must(w.pay(w.kunde, paid, { date: '2026-11-20' }), 'pay');
    assert.deepEqual(marks(w.propose()), [['CHF', 67000, paid, 0, covers]]);
  }
});

test('the figures row by row: fees are no business of a credit note, several share one invoice, a linked one lowers what is asked', () => {
  const w = world('cn-rows', { fee: 0 });
  const ctx = { store: w.deps.store, workspaceId: w.workspaceId };
  const doc = (over) => ({ kind: 'document', direction: 'incoming', documentId: 'inv', paymentId: null, number: null, dueDate: null, customerId: w.kunde, currency: 'CHF', openMinor: 0, dunningFeeMinor: 0, creditedDocumentId: null, creditedOpenMinor: 0, ...over });
  const note = (documentId, openMinor) => doc({ documentId, direction: 'outgoing', openMinor, creditedDocumentId: 'inv' });
  const credit = (rows) => [...customerCreditsOf(ctx, rows).values()].map((c) => c.creditMinor);
  assert.deepEqual(credit([doc({ openMinor: 1500, dunningFeeMinor: 1500 }), note('g1', -64000)]), [64000]);
  assert.deepEqual(credit([doc({ openMinor: 50000 }), note('g1', -40000), note('g2', -40000)]), [30000]);

  const first = w.invoice(w.kunde, 64000);
  w.creditNote(first, { mode: 'partial', amountMinor: 14000 });
  must(w.pay(w.kunde, 10000), 'pay');
  w.setNow('2026-10-20');
  assert.deepEqual(marks(w.propose()), [['CHF', 50000, 10000, 0, false]]);
});

test('a prepayment counts at most what is still open of it, and at most what is still held', () => {
  const w = world('cn-prepaid-cap', { fee: 0 });
  w.c('settings_set', { key: 'bank.anzahlung_vat', value: true, reason: 'Prüfung' });
  w.invoice(w.kunde, 64000);
  must(w.pay(w.kunde, 108100, { onAccountKind: 'anzahlung' }), 'prepayment');
  must(w.pay(w.kunde, 48100, { direction: 'outgoing', date: '2026-09-10' }), 'back');
  w.setNow('2026-10-20');
  assert.deepEqual(marks(w.propose()), [['CHF', 64000, 0, 60000, false]]);
});

test("an issue that names its own value beats the run's, and the newest value is the one in force", () => {
  const made = (name, own, atIssue) => {
    const w = world(name, { fee: 0 });
    w.invoice(w.kunde, 64000);
    w.invoice(w.customer('Andere AG'), 20000);
    must(w.pay(w.kunde, 64000), 'pay');
    w.setNow('2026-10-20');
    const run = w.propose({ netCredits: own });
    const issued = must(w.issue(run.runId, { netCredits: atIssue }), 'issue');
    return [issued.items.length, marks(issued), left(issued.leftOut), issued.netCreditsOverride.mode];
  };
  assert.deepEqual(made('cn-beats-1', 'warn', 'skip'), [1, [], [['CHF', 64000, 64000]], 'skip']);
  assert.deepEqual(made('cn-beats-2', 'warn', 'ignore'), [2, [], [], 'ignore']);
  assert.deepEqual(made('cn-beats-3', 'ignore', 'warn'), [2, [['CHF', 64000, 64000, 0, true]], [], 'warn']);
});

test('a run discarded while another process issues it writes nothing', () => {
  const w = world('cn-gone');
  w.invoice(w.kunde, 64000);
  w.setNow('2026-10-20');
  const { runId } = w.propose();
  const before = w.entries();
  const store = w.deps.store;
  const remember = store.rememberIdempotent.bind(store);
  let between = true;
  store.rememberIdempotent = (ws, key, scope, fn) => {
    if (between && scope === 'issue_dunning_run') {
      between = false;
      w.c('discard_dunning_run', { runId, confirmed: true });
    }
    return remember(ws, key, scope, fn);
  };
  const res = w.issue(runId);
  assert.deepEqual([res.ok, res.error, w.entries()], [false, 'not_found', before]);
});

test('booking a skipped fee later takes no credit value, and the answer says so', () => {
  const skipped = (name) => {
    const w = world(name);
    w.invoice(w.kunde, 64000);
    w.setNow('2026-10-20');
    const { runId } = w.propose();
    w.c('lock_period', { period: '2026-10', kind: 'hard' });
    assert.equal(must(w.issue(runId), 'issue').feeSkippedReason, 'period_locked');
    w.c('unlock_period', { period: '2026-10' });
    return { w, runId };
  };
  const { w, runId } = skipped('cn-recover');
  const input = { runId, confirmed: true, netCredits: 'skip', idempotencyKey: 'later' };
  const booked = must(w.raw('issue_dunning_run', input), 'recover');
  assert.deepEqual([booked.feeRecovered, booked.netCreditsApplied, booked.netCreditsOverride], [true, false, null]);
  assert.deepEqual(w.raw('issue_dunning_run', input), booked);
  const plain = skipped('cn-recover-plain');
  const usual = must(plain.w.issue(plain.runId), 'recover');
  assert.deepEqual([usual.feeRecovered, 'netCreditsApplied' in usual], [true, false]);
});
