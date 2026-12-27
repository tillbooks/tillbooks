/**
 * US-A15.34: a reminder asks for what the customer still owes on the invoice: its amount less payments (write-off and
 * Skonto with them) less its linked credit notes, plus the reminder fees booked on it and still open.
 *
 * The figures: an invoice over 640.00 due on 30.09.2026, a credit note of 140.00 on it, a run on 20.10.2026. `agree`
 * holds every place that states the amount to one figure: the run, the letter, its total, the decoded QR code, the mail
 * text, the open item, what a payment can still settle, and account 1100 once exactly that amount has come in.
 * Synthetic by construction; everything through the registry, on the test's own clock.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { rasterizePdfOps, decode } from '../fixtures/qr-decode.mjs';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function world(name, { fee = 0 } = {}) {
  let now = '2026-09-01T08:00:00.000Z';
  let n = 0;
  const clock = { now: () => now };
  const store = new SqliteStore({ clock, location: ':memory:' });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name, idempotencyKey: `${name}-ws` }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const raw = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input });
  const c = (verb, input) => must(raw(verb, input), verb);
  const read = (verb, input = {}) => must(getAction(verb).run(deps, { workspaceId, ...input }), verb);
  must(getAction('vat_seed_defaults').run(deps, { workspaceId }), 'vat_seed_defaults');
  must(getAction('set_vat_method').run(deps, { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  c('set_creditor_profile', {
    creditorName: 'Werkstatt Beispiel GmbH',
    address: { street: 'Musterweg', buildingNo: '1', zip: '9999', town: 'Musterlingen', country: 'CH' },
    iban: 'CH9300762011623852957',
  });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const w = {
    deps, workspaceId, raw, c, read, acc,
    db: store.db,
    setNow: (d) => (now = `${d}T08:00:00.000Z`),
    customer: (label) =>
      c('create_contact', { partyRole: 'customer', name: label, email: 'kunde@example.test', address: { street: 'Probegasse', houseNo: '5', zip: '9998', city: 'Probewil', country: 'CH' } }).contact.id,
    fee(minor) {
      const base = { bookFee: minor > 0, feeMinor: minor, feeIncomeAccountId: minor > 0 ? acc('3600') : null, interestBp: 500, deadlineDays: 10, showInterest: false };
      c('set_dunning_config', { levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, ...base })) });
    },
    invoice(minor = 64000, { contactId = w.kunde, dueDate = '2026-09-30', currency = 'CHF' } = {}) {
      const id = c('create_document', { type: 'invoice', contactId, currency, dueDate, lines: [{ description: 'Arbeit', unitPriceMinor: minor }] }).document.id;
      c('issue_invoice', { invoiceId: id });
      return id;
    },
    pay(allocations, { currency, ...rest } = {}) {
      const amountMinor = allocations.reduce((s, a) => s + a.amountMinor, 0); // `rest.amountMinor`: money parked
      return c('record_payment', {
        direction: 'incoming', date: now.slice(0, 10), amountMinor, bankAccountId: acc('1020'), counterpartyKind: 'customer', counterpartyId: w.kunde,
        intent: 'post_payment', allocations, ...(currency === undefined ? {} : { currency }), ...rest,
      });
    },
    creditNote(invoiceId, minor = 14000) {
      const made = c('create_credit_note', { fromInvoiceId: invoiceId, ...(minor === 'full' ? { mode: 'full' } : { mode: 'partial', amountMinor: minor }) });
      const id = made.creditNoteId ?? made.document.id;
      c('issue_credit_note', { creditNoteId: id });
      return id;
    },
    cancel: (documentId) => c('transition_document', { documentId, to: 'cancelled' }),
    propose: (extra) => c('propose_dunning_run', extra),
    issue: (runId) => c('issue_dunning_run', { runId, confirmed: true }),
    run: (runId) => read('get_dunning_run', { runId }),
    /** One reminder, issued on the day the clock stands on. */
    remind: () => w.issue(w.propose().runId),
    open: () => read('list_open_items', { worklist: true }),
    balance1100: () =>
      store.db
        .prepare(
          `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net FROM journal_line l
             JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
            WHERE a.workspace_id = ? AND a.number = '1100' AND e.status = 'posted'`,
        )
        .get(workspaceId).net,
    entries: () => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n,
  };
  w.kunde = w.customer('Kunde Synthetik AG');
  w.fee(fee);
  return w;
}

/** Every content stream of the letter: page 1 the text, then one page per invoice. */
function streams(base64) {
  const bytes = Buffer.from(base64, 'base64').toString('latin1');
  return bytes.split('stream\n').slice(1).filter((_, i) => i % 2 === 0).map((s) => s.slice(0, s.indexOf('\nendstream')));
}

const textOf = (stream) => [...stream.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, '$1'));

/** The amount and currency of the QR code itself, read back by a decoder TILL did not write (elements 19 and 20). */
function qrOf(content) {
  const [, x, y, size] = /1 1 1 rg (-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+) re f/.exec(content) ?? [];
  if (x === undefined) return null;
  const cm = /([\d.]+) 0 0 -([\d.]+) (-?[\d.]+) (-?[\d.]+) cm/.exec(content);
  const text = decode(rasterizePdfOps(content, { xPt: Number(x), yPt: Number(y), sizePt: Number(size), moduleSizePt: Number(cm[1]) })).text;
  const lines = text.split(/\r?\n/);
  return `${lines[19]} ${lines[18]}`;
}

function letter(w, runId, debtorId = w.kunde) {
  const { pdf } = w.read('get_dunning_pdf', { runId, debtorId });
  const [page, ...parts] = streams(pdf.base64);
  const lines = textOf(page);
  return { pdf, lines, text: lines.join(' '), qr: parts.map(qrOf) };
}

const chf = (minor, currency = 'CHF') => {
  const [f, r] = [Math.floor(minor / 100), String(minor % 100).padStart(2, '0')];
  return `${currency} ${String(f).replace(/\B(?=(\d{3})+(?!\d))/g, "'")}.${r}`;
};

/**
 * One invoice of an issued run, held to one figure everywhere. `open`: the invoice's own rest; `fees`: earlier booked
 * fees still open; `fee`: the fee of this letter. Then exactly that amount is paid, and nothing is left on 1100.
 */
function agree(w, runId, { doc, open, fees = 0, fee = 0, currency = 'CHF', settle = true }) {
  const run = w.run(runId);
  const item = run.items.find((i) => i.documentId === doc);
  assert.deepEqual([item.overdueMinor, item.principalMinor, item.demandedFeeMinor], [open + fees, open, fee], 'the run');
  assert.equal(run.debtors.find((d) => d.debtorId === item.debtorId).totalsByCurrency[currency], open + fees + fee, 'the total of the run');

  const l = letter(w, runId);
  const said = fees > 0 ? `offen ${chf(open, currency)}, zzgl. bereits verrechnete Mahngebühren ${chf(fees, currency)}` : `offen ${chf(open, currency)} `;
  assert.ok(l.text.includes(said), `the letter says «${said}»: ${l.text}`);
  assert.equal(l.text.includes('verrechnete Mahngebühren'), fees > 0, 'no word about fees nobody booked');
  assert.equal(l.lines.some((x) => x.startsWith('Mahngebühr: ')), fee > 0);
  assert.ok(l.text.includes(`Total offener Betrag: ${chf(open + fees + fee, currency)}`), l.text);
  assert.deepEqual(l.qr, [`${currency} ${((open + fees + fee) / 100).toFixed(2)}`], 'the decoded QR code');
  assert.deepEqual(l.pdf.qrParts.map((p) => p.amountMinor), [open + fees + fee], 'the PDF verb');

  const rest = handleRest('get_dunning_run', { workspaceId: w.workspaceId, runId }, w.deps);
  assert.deepEqual(rest.body.items.map((i) => i.overdueMinor), run.items.map((i) => i.overdueMinor), 'the REST twin');

  const mail = w.read('dispatch_preview', { documentKind: 'dunning_run', runId }).messages[0];
  assert.ok(mail.body.includes(` ${chf(open + fees + fee, currency)} `), `the mail text: ${JSON.stringify(mail)}`);

  const row = w.open().items.find((i) => i.documentId === doc);
  assert.deepEqual([row.openMinor - row.creditedOpenMinor, row.dunningFeeMinor, row.payableMinor], [open + fees + fee, fees + fee, open + fees + fee], 'the open item');
  if (!settle) return;

  const feeItems = w.db
    .prepare(`SELECT id, fee_minor AS minor FROM dunning_item WHERE workspace_id = ? AND document_id = ? AND fee_booked = 1 AND fee_minor > 0`)
    .all(w.workspaceId, doc);
  assert.equal(feeItems.reduce((s, f) => s + f.minor, 0), fees + fee, 'the fees are really booked');
  w.pay([{ documentId: doc, amountMinor: open }, ...feeItems.map((f) => ({ dunningItemId: f.id, amountMinor: f.minor }))], currency === 'CHF' ? {} : { currency });
  const after = w.open();
  assert.equal(after.items.find((i) => i.documentId === doc)?.payableMinor ?? 0, 0, 'paid: nothing is left to settle');
  assert.equal(after.reconciled, true);
  assert.equal(after.baseTotalOpenMinor, w.balance1100(), 'and the list ties to 1100');
  if (currency === 'CHF') assert.equal(w.balance1100(), 0, '1100 is empty');
}

test('one credit note of 140.00 on 640.00: 500.00 everywhere, no word about fees', () => {
  const w = world('rao-one');
  const doc = w.invoice();
  w.creditNote(doc);
  w.setNow('2026-10-20');
  const draft = w.propose();
  assert.deepEqual([draft.items[0].overdueMinor, draft.debtors[0].totalsByCurrency], [50000, { CHF: 50000 }], 'the review already says it');
  const before = w.entries();
  w.issue(draft.runId);
  assert.equal(w.entries(), before, 'without a fee the issue books nothing');
  agree(w, draft.runId, { doc, open: 50000 });
});

test('two credit notes: both come off', () => {
  const w = world('rao-two');
  const doc = w.invoice();
  w.creditNote(doc, 14000);
  w.creditNote(doc, 6000);
  w.setNow('2026-10-20');
  agree(w, w.remind().runId, { doc, open: 44000 });
});

test('a credit note and a part payment, and Skonto and a write-off with it: what is left of all of it', () => {
  const w = world('rao-part');
  const doc = w.invoice();
  w.creditNote(doc);
  w.pay([{ documentId: doc, amountMinor: 10000 }]);
  w.setNow('2026-10-20');
  agree(w, w.remind().runId, { doc, open: 40000 });

  const v = world('rao-relief');
  const other = v.invoice();
  v.creditNote(other);
  v.pay([{ documentId: other, amountMinor: 10000, writeOffMinor: 100 }]);
  v.pay([{ documentId: other, amountMinor: 10000, skontoMinor: 400, skontoReason: 'Teilzahlung' }]);
  v.setNow('2026-10-20');
  agree(v, v.remind().runId, { doc: other, open: 29500 });
});

test('money that was parked comes off once it is set against the invoice, beside the credit note', () => {
  const w = world('rao-parked');
  const doc = w.invoice();
  w.creditNote(doc);
  const parked = w.pay([], { amountMinor: 20000 });
  w.setNow('2026-10-20');
  const draft = w.propose();
  assert.equal(draft.items[0].overdueMinor, 50000, 'parked money is named beside the reminder, never taken off it');
  w.c('allocate_payment', { intent: 'allocate_payment', paymentId: parked.paymentId ?? parked.payment.id, allocations: [{ documentId: doc, amountMinor: 20000 }] });
  w.issue(draft.runId);
  agree(w, draft.runId, { doc, open: 30000 });
});

test('a credit note and an open booked fee: the letter names 500.00 and the 15.00, also with a new fee on top', () => {
  for (const fee of [0, 2000]) {
    const w = world(`rao-fee-${fee}`, { fee: 1500 });
    const doc = w.invoice();
    w.setNow('2026-10-12');
    agree(w, w.remind().runId, { doc, open: 64000, fee: 1500, settle: false });
    w.creditNote(doc);
    w.fee(fee);
    w.setNow('2026-10-26');
    const second = w.remind();
    assert.equal(second.items[0].level, 2);
    agree(w, second.runId, { doc, open: 50000, fees: 1500, fee });
  }
});

test('an earlier fee that was paid or taken back is not named again', () => {
  const paid = world('rao-fee-paid', { fee: 1500 });
  const a = paid.invoice();
  paid.setNow('2026-10-12');
  const first = paid.remind();
  paid.creditNote(a);
  paid.pay([{ dunningItemId: first.items[0].id, amountMinor: 1500 }]);
  paid.fee(0);
  paid.setNow('2026-10-26');
  const second = paid.remind();
  assert.deepEqual([second.items[0].overdueMinor, second.items[0].principalMinor], [50000, 50000]);
  assert.doesNotMatch(letter(paid, second.runId).text, /Mahngebühr/);

  const back = world('rao-fee-back', { fee: 1500 });
  const b = back.invoice();
  back.setNow('2026-10-12');
  const run = back.remind();
  back.creditNote(b);
  back.c('dunning_fee_reverse', { runId: run.runId });
  back.fee(0);
  back.setNow('2026-10-26');
  const next = back.remind();
  assert.deepEqual([next.items[0].overdueMinor, next.items[0].principalMinor], [50000, 50000]);
  assert.doesNotMatch(letter(back, next.runId).text, /Mahngebühr/);
});

test('a second reminder after a first one: the credit note issued between them comes off, the first letter stands', () => {
  const w = world('rao-second');
  const doc = w.invoice();
  w.setNow('2026-10-12');
  const first = w.remind();
  agree(w, first.runId, { doc, open: 64000, settle: false });
  const frozen = letter(w, first.runId).pdf.base64;
  w.creditNote(doc);
  w.setNow('2026-10-26');
  const second = w.remind();
  assert.equal(second.items[0].level, 2);
  agree(w, second.runId, { doc, open: 50000 });
  assert.equal(letter(w, first.runId).pdf.base64, frozen, 'the issued letter keeps what it asked (D73)');
});

test('a credit note issued between the proposal and the issue comes off at the issue; a replay answers the same', () => {
  const w = world('rao-between');
  const doc = w.invoice();
  w.setNow('2026-10-20');
  const draft = w.propose();
  assert.equal(draft.items[0].overdueMinor, 64000);
  w.creditNote(doc);
  const input = { runId: draft.runId, confirmed: true, idempotencyKey: 'once' };
  const issued = w.c('issue_dunning_run', input);
  assert.deepEqual(w.c('issue_dunning_run', input), issued);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM dunning_item WHERE document_id = ?').get(doc).n, 1);
  agree(w, draft.runId, { doc, open: 50000 });
});

test('a run only proposed by the code before heals at its issue', () => {
  const w = world('rao-heal');
  const doc = w.invoice();
  w.creditNote(doc);
  w.setNow('2026-10-20');
  const draft = w.propose();
  // What that code wrote: the gross as the open amount, the rest after the credit note as the principal.
  w.db.prepare('UPDATE dunning_item SET overdue_minor = 64000 WHERE run_id = ?').run(draft.runId);
  w.issue(draft.runId);
  agree(w, draft.runId, { doc, open: 50000 });
});

test('a letter issued by the code before keeps every word and its QR amount when it is printed again', () => {
  const w = world('rao-old');
  const doc = w.invoice();
  w.creditNote(doc);
  w.setNow('2026-10-20');
  const run = w.remind();
  w.db.prepare('UPDATE dunning_item SET overdue_minor = 64000 WHERE run_id = ?').run(run.runId);
  const l = letter(w, run.runId);
  const number = run.items[0].number;
  const from = l.lines.findIndex((x) => x.startsWith('Rechnung '));
  assert.equal(
    l.lines.slice(from, l.lines.findIndex((x) => x.startsWith('Wir bitten'))).filter((x) => x !== '').join(' '),
    `Rechnung ${number}, fällig am 30.09.2026: offen CHF 500.00, zzgl. bereits verrechnete Mahngebühren CHF 140.00 (20 Tage überfällig), zahlbar bis 30.10.2026 Total offener Betrag: CHF 640.00`,
  );
  assert.deepEqual([l.qr, l.pdf.qrParts[0].amountMinor], [['CHF 640.00'], 64000]);
  assert.deepEqual([w.run(run.runId).items[0].overdueMinor, w.run(run.runId).items[0].changeSinceIssue], [64000, null], 'and the run says what it asked');
  // The next level asks for what is really open.
  w.setNow('2026-11-02');
  agree(w, w.remind().runId, { doc, open: 50000 });
});

test('a credit note issued between the issue and the send: the letter is held as «credited» and keeps its figures', () => {
  const w = world('rao-send');
  const doc = w.invoice();
  w.creditNote(doc);
  w.setNow('2026-10-20');
  const run = w.remind();
  assert.equal(w.run(run.runId).items[0].changeSinceIssue, null, 'the credit note it already took off is no change');
  w.creditNote(doc, 5000);
  assert.equal(w.run(run.runId).items[0].changeSinceIssue, 'credited');
  const box = [];
  w.deps.emailRelay = { send: (m) => (box.push(m), { ok: true, messageId: 'm' }) };
  const sent = w.c('send_dunning_run', { runId: run.runId, confirmed: true });
  assert.deepEqual([box.length, sent.outcomes.map((o) => o.outcome)], [0, ['credited']]);
  const l = letter(w, run.runId);
  assert.ok(l.text.includes('Total offener Betrag: CHF 500.00'), 'the issued letter is not rewritten');
});

test('unchanged since the issue, the part-credited letter goes out', () => {
  const w = world('rao-send-ok');
  const doc = w.invoice();
  w.creditNote(doc);
  w.setNow('2026-10-20');
  const run = w.remind();
  const box = [];
  w.deps.emailRelay = { send: (m) => (box.push(m), { ok: true, messageId: 'm' }) };
  assert.equal(w.c('send_dunning_run', { runId: run.runId, confirmed: true }).status, 'sent');
  assert.equal(box.length, 1);
  assert.equal(box[0].pdfBase64, letter(w, run.runId).pdf.base64);
  agree(w, run.runId, { doc, open: 50000 });
});

test('nothing left, or a credit note above the rest: no reminder, before the proposal and before the issue', () => {
  for (const [name, paid, credit] of [['full', 0, 'full'], ['above', 60000, 14000], ['exact', 50000, 14000]]) {
    const before = world(`rao-none-${name}`);
    const settle = (w, doc) => {
      if (paid > 0) w.pay([{ documentId: doc, amountMinor: paid }]);
      w.creditNote(doc, credit);
    };
    settle(before, before.invoice());
    before.setNow('2026-10-20');
    assert.equal(before.propose().reason, 'nothing_overdue', name);

    const late = world(`rao-none-late-${name}`);
    const doc = late.invoice();
    late.setNow('2026-10-20');
    const draft = late.propose();
    settle(late, doc);
    const res = late.raw('issue_dunning_run', { runId: draft.runId, confirmed: true });
    assert.deepEqual([res.error, res.reason], ['nothing_to_issue', 'every_proposed_item_is_settled'], name);
  }
});

test('a credit note that covers the invoice while a booked fee is open: no reminder, and the fee stays on the list', () => {
  for (const when of ['before the proposal', 'before the issue']) {
    const w = world(`rao-only-fee-${when.length}`, { fee: 1500 });
    const doc = w.invoice();
    w.setNow('2026-10-12');
    w.remind();
    w.setNow('2026-10-26');
    const draft = when === 'before the issue' ? w.propose() : null;
    w.creditNote(doc, 'full');
    if (draft === null) assert.equal(w.propose().reason, 'nothing_overdue');
    else assert.equal(w.raw('issue_dunning_run', { runId: draft.runId, confirmed: true }).error, 'nothing_to_issue');
    const row = w.open().items.find((i) => i.documentId === doc);
    assert.deepEqual([row.dunningFeeMinor, row.payableMinor, w.balance1100()], [1500, 1500, 1500]);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM dunning_item i JOIN dunning_run r ON r.id = i.run_id WHERE r.status <> 'proposed' AND (i.principal_minor <= 0 OR i.overdue_minor < i.principal_minor)").get().n, 0);
  }
});

test('a credit note cancelled again: the invoice is owed in full, whenever that happens before the issue', () => {
  const w = world('rao-cancelled');
  const doc = w.invoice();
  w.cancel(w.creditNote(doc));
  w.setNow('2026-10-20');
  agree(w, w.remind().runId, { doc, open: 64000 });

  const late = world('rao-cancelled-late');
  const second = late.invoice();
  const cn = late.creditNote(second);
  late.setNow('2026-10-20');
  const draft = late.propose();
  assert.equal(draft.items[0].overdueMinor, 50000);
  late.cancel(cn);
  late.issue(draft.runId);
  agree(late, draft.runId, { doc: second, open: 64000 });
});

test('a payment taken back between the proposal and the issue never turns into a fee, beside a real one', () => {
  const w = world('rao-reversed', { fee: 1500 });
  const doc = w.invoice();
  w.setNow('2026-10-12');
  w.remind();
  w.fee(0);
  const paid = w.pay([{ documentId: doc, amountMinor: 1000 }]);
  w.setNow('2026-10-26');
  const draft = w.propose();
  assert.deepEqual([draft.items[0].overdueMinor, draft.items[0].principalMinor], [64500, 63000]);
  w.c('reverse_payment', { intent: 'reverse_payment', paymentId: paid.paymentId ?? paid.payment.id });
  w.issue(draft.runId);
  agree(w, draft.runId, { doc, open: 64000, fees: 1500 });
});

test('a credit note dated after the run: the look back says what was open then, the issue what is owed now', () => {
  const w = world('rao-dated');
  const doc = w.invoice();
  w.setNow('2026-10-20');
  w.creditNote(doc);
  w.setNow('2026-10-22');
  const draft = w.propose({ asOf: '2026-10-15' });
  assert.equal(draft.items[0].overdueMinor, 64000);
  w.issue(draft.runId);
  agree(w, draft.runId, { doc, open: 50000 });
});

test('an invoice in euro', () => {
  const w = world('rao-eur', { fee: 1500 });
  w.c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-09-01', source: 'manual', method: 'daily', provenance: 'Prüfung' });
  const doc = w.invoice(64000, { currency: 'EUR' });
  w.creditNote(doc);
  w.setNow('2026-10-20');
  const run = w.remind();
  w.c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-10-20', source: 'manual', method: 'daily', provenance: 'Prüfung' });
  agree(w, run.runId, { doc, open: 50000, currency: 'EUR' });
});

test('two invoices of one customer, one of them credited: each line its own figure, and the sum of both', () => {
  const w = world('rao-pair');
  const credited = w.invoice();
  const plain = w.invoice(20000);
  w.creditNote(credited);
  w.setNow('2026-10-20');
  const run = w.remind();
  const minor = (doc) => run.items.find((i) => i.documentId === doc).overdueMinor;
  assert.deepEqual([minor(credited), minor(plain), run.debtors[0].totalsByCurrency.CHF], [50000, 20000, 70000]);
  const l = letter(w, run.runId);
  assert.doesNotMatch(l.text, /Mahngebühr/);
  assert.match(l.text, /Total offener Betrag: CHF 700\.00/);
  assert.deepEqual(l.qr.toSorted(), ['CHF 200.00', 'CHF 500.00']);
  const mail = w.read('dispatch_preview', { documentKind: 'dunning_run', runId: run.runId }).messages;
  assert.equal(mail.length, 1);
  assert.match(JSON.stringify(mail[0]), / CHF 700\.00 /);
  w.pay([{ documentId: credited, amountMinor: 50000 }, { documentId: plain, amountMinor: 20000 }]);
  assert.deepEqual([w.balance1100(), w.open().baseTotalOpenMinor], [0, 0]);
});

test('money that covers the 500.00 leaves the customer out under `skip`: the same figure decides', () => {
  for (const [parked, out] of [[50000, true], [49999, false]]) {
    const w = world(`rao-skip-${parked}`);
    w.c('settings_set', { key: 'dunning.net_credits', value: 'skip', reason: 'Prüfung' });
    w.creditNote(w.invoice());
    w.pay([], { amountMinor: parked });
    w.setNow('2026-10-20');
    assert.equal(w.propose().reason ?? null, out ? 'credit_covers' : null);
  }
});
