/**
 * US-A15.35: the mail text of a reminder names the total its letter asks for: this letter's own fee included, in the
 * invoice's currency, one figure per currency. Held against the letter itself, never against a sum of this test.
 * Synthetic by construction; everything through the registry, on the test's own clock.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function world(name, { fee = 1500 } = {}) {
  let now = '2026-09-01T08:00:00.000Z';
  let n = 0;
  const clock = { now: () => now };
  const store = new SqliteStore({ clock, location: ':memory:' });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name, idempotencyKey: `${name}-ws` }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const c = (verb, input = {}) => must(getAction(verb).run(deps, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input }), verb);
  const read = (verb, input = {}) => must(getAction(verb).run(deps, { workspaceId, ...input }), verb);
  must(getAction('vat_seed_defaults').run(deps, { workspaceId }), 'vat_seed_defaults');
  must(getAction('set_vat_method').run(deps, { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  c('set_creditor_profile', {
    creditorName: 'Werkstatt Beispiel GmbH',
    address: { street: 'Musterweg', buildingNo: '1', zip: '9999', town: 'Musterlingen', country: 'CH' },
    iban: 'CH9300762011623852957',
  });
  c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-09-01', source: 'manual', method: 'daily', provenance: 'Prüfung' });
  const feeAccount = store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3600'").get(workspaceId).id;
  c('set_dunning_config', {
    levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, bookFee: fee > 0, feeMinor: fee, feeIncomeAccountId: fee > 0 ? feeAccount : null, interestBp: 500, deadlineDays: 10, showInterest: false })),
  });
  return {
    deps, workspaceId, c, read,
    setNow: (d) => (now = `${d}T08:00:00.000Z`),
    customer: (label, lang) =>
      c('create_contact', { partyRole: 'customer', name: label, email: 'kunde@example.test', ...(lang === undefined ? {} : { lang }), address: { street: 'Probegasse', houseNo: '5', zip: '9998', city: 'Probewil', country: 'CH' } }).contact.id,
    invoice(contactId, minor, currency = 'CHF', dueDate = '2026-09-30') {
      const id = c('create_document', { type: 'invoice', contactId, currency, dueDate, lines: [{ description: 'Arbeit', unitPriceMinor: minor }] }).document.id;
      c('issue_invoice', { invoiceId: id });
      return id;
    },
    mails: (runId, extra = {}) => read('dispatch_preview', { documentKind: 'dunning_run', runId, ...extra }).messages,
  };
}

/** The letter's own words, page 1: every «Total offener Betrag», in the order printed. */
function totalsOf(w, runId, debtorId) {
  const { pdf } = w.read('get_dunning_pdf', { runId, debtorId });
  const bytes = Buffer.from(pdf.base64, 'base64').toString('latin1');
  const page = bytes.slice(bytes.indexOf('stream\n') + 7, bytes.indexOf('\nendstream'));
  const lines = [...page.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1]);
  return lines.filter((l) => l.startsWith('Total offener Betrag: ')).map((l) => l.slice('Total offener Betrag: '.length));
}

test('the fee of this letter is in the mail text, as in the letter', () => {
  const w = world('rmt-fee');
  const kunde = w.customer('Kunde Synthetik AG');
  w.invoice(kunde, 50000);
  w.setNow('2026-10-20');
  const { runId } = w.c('issue_dunning_run', { runId: w.c('propose_dunning_run').runId, confirmed: true });
  assert.deepEqual(totalsOf(w, runId, kunde), ['CHF 515.00']);
  const [mail] = w.mails(runId);
  assert.match(mail.body, / CHF 515\.00 offen/);
  const rest = handleRest('dispatch_preview', { workspaceId: w.workspaceId, documentKind: 'dunning_run', runId }, w.deps);
  assert.equal(rest.body.messages[0].body, mail.body, 'the REST twin');
});

test('a proposed run names the planned fee, as its own view does, and the issue changes nothing', () => {
  const w = world('rmt-proposed');
  w.invoice(w.customer('Kunde Synthetik AG'), 50000);
  w.setNow('2026-10-20');
  const { runId } = w.c('propose_dunning_run');
  const before = w.mails(runId)[0].body;
  assert.equal(w.read('get_dunning_run', { runId }).debtors[0].totalsByCurrency.CHF, 51500);
  assert.match(before, / CHF 515\.00 offen/);
  w.c('issue_dunning_run', { runId, confirmed: true });
  assert.equal(w.mails(runId)[0].body, before);
});

test('a reminder in euro says euro', () => {
  const w = world('rmt-eur', { fee: 0 });
  const kunde = w.customer('Kunde Synthetik AG');
  w.invoice(kunde, 50000, 'EUR');
  w.setNow('2026-10-20');
  const { runId } = w.c('issue_dunning_run', { runId: w.c('propose_dunning_run').runId, confirmed: true });
  assert.deepEqual(totalsOf(w, runId, kunde), ['EUR 500.00']);
  const [mail] = w.mails(runId);
  assert.match(mail.body, / EUR 500\.00 offen/);
  assert.doesNotMatch(mail.body, /CHF/);
});

test('euro and francs in one letter are named one beside the other, never added', () => {
  const w = world('rmt-mixed', { fee: 0 });
  const kunde = w.customer('Kunde Synthetik AG');
  const other = w.customer('Zweite Synthetik AG');
  w.invoice(kunde, 50000, 'EUR', '2026-09-20');
  w.invoice(kunde, 20000, 'CHF', '2026-09-30');
  w.invoice(other, 7000);
  w.setNow('2026-10-20');
  const { runId } = w.c('issue_dunning_run', { runId: w.c('propose_dunning_run').runId, confirmed: true });
  assert.deepEqual(totalsOf(w, runId, kunde), ['EUR 500.00', 'CHF 200.00']);
  assert.match(w.mails(runId, { contactId: kunde })[0].body, / EUR 500\.00, CHF 200\.00 offen/);
  assert.match(w.mails(runId, { contactId: other })[0].body, / CHF 70\.00 offen/, 'the other customer has its own sum');
});

test('a saved text with {{currency}} names the currencies of the letter', () => {
  const w = world('rmt-currency', { fee: 0 });
  const kunde = w.customer('Kunde Synthetik AG');
  w.c('dispatch_text_upsert', { documentKind: 'dunning_run', locale: 'de-CH', subject: 'Offen in {{currency}}', body: '{{overdue_total}}' });
  w.invoice(kunde, 50000, 'EUR', '2026-09-20');
  w.invoice(kunde, 20000, 'CHF', '2026-09-30');
  w.setNow('2026-10-20');
  const [mail] = w.mails(w.c('propose_dunning_run').runId);
  assert.deepEqual([mail.subject, mail.body], ['Offen in EUR, CHF', 'EUR 500.00, CHF 200.00']);
});

test('a letter re-issued after its fee was taken back asks without it, and so does the mail text', () => {
  const w = world('rmt-reversed');
  const kunde = w.customer('Kunde Synthetik AG');
  w.invoice(kunde, 50000);
  w.setNow('2026-10-20');
  const { runId } = w.c('issue_dunning_run', { runId: w.c('propose_dunning_run').runId, confirmed: true });
  w.c('dunning_fee_reverse', { runId, confirmed: true });
  const [total] = totalsOf(w, runId, kunde);
  assert.ok(w.mails(runId)[0].body.includes(` ${total} offen`), `${total}: ${w.mails(runId)[0].body}`);
});

test('a euro invoice is charged no fee, so none is named, before the issue and after it', () => {
  const w = world('rmt-eur-fee');
  const kunde = w.customer('Kunde Synthetik AG');
  w.invoice(kunde, 50000, 'EUR', '2026-09-20');
  w.invoice(kunde, 20000, 'CHF', '2026-09-30');
  w.setNow('2026-10-20');
  const { runId } = w.c('propose_dunning_run');
  const before = w.mails(runId)[0].body;
  w.c('issue_dunning_run', { runId, confirmed: true });
  const said = totalsOf(w, runId, kunde).join(', ');
  assert.ok(w.mails(runId)[0].body.includes(` ${said} offen`), `${said}: ${w.mails(runId)[0].body}`);
  assert.equal(before, w.mails(runId)[0].body);
});
