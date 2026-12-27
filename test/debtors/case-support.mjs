// The book the D344 part 2 suites share: a clock the test moves, one or more customers with issued invoices, a reminder
// policy that books a fee, and the reads that prove nothing was posted or rewritten.
// SYNTHETIC BY CONSTRUCTION: invented names and amounts; a published-format test QR-IBAN.

import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { receivablesBalance } from './support.mjs';

export const FEE = 2000;

export function must(res, what = 'call') {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/** `at` is the first instant; `w.at(day)` moves the clock to noon UTC of a day. */
export function book({ day = '2026-06-10', actor = 'studio', shared, name = 'Musterwerk GmbH' } = {}) {
  let now = `${day}T12:00:00.000Z`;
  const clock = shared?.clock ?? { now: () => now };
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = shared?.deps ?? { store, clock, ids: sequenceIdGen(), actor };
  const workspaceId = must(getAction('create_workspace').run(deps, { name, idempotencyKey: `ws-${name}` })).workspaceId;
  let n = 0;
  const w = {
    deps,
    store,
    clock,
    workspaceId,
    at: (d) => (now = d.length > 10 ? d : `${d}T12:00:00.000Z`),
    call: (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input }),
    /** Runs a write under a key of its own. */
    act: (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input }),
    accId: (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id,
    count: (table, where = '1 = 1', ...p) =>
      store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND ${where}`).get(workspaceId, ...p).n,
    entries: () => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n,
    set: (key, value) => must(w.act('settings_set', { key, value, reason: 'Testfall' }), key),
    customer: (label) =>
      must(
        w.act('create_contact', {
          partyRole: 'customer',
          name: `Beispielkunde ${label}`,
          address: { street: 'Lindenweg', houseNo: '4', zip: '1234', city: 'Musterdorf', country: 'CH' },
          email: `${label.toLowerCase()}@kunde.example`,
        }),
      ).contact.id,
    invoice: (contactId, { netMinor = 100000, dueDate = '2026-06-01', currency = 'CHF' } = {}) => {
      const id = must(
        w.act('create_document', {
          type: 'invoice',
          contactId,
          currency,
          dueDate,
          lines: [{ description: 'Beratung', unitPriceMinor: netMinor, taxCode: 'UST81' }],
        }),
      ).document.id;
      must(w.act('issue_invoice', { invoiceId: id }), 'issue_invoice');
      return id;
    },
    pay: (contactId, documentId, amountMinor, date) =>
      must(
        w.act('record_payment', {
          direction: 'incoming',
          date,
          amountMinor,
          bankAccountId: w.accId('1020'),
          counterpartyKind: 'customer',
          counterpartyId: contactId,
          allocations: [{ documentId, amountMinor }],
          intent: 'post_payment',
        }),
        'record_payment',
      ),
    policy: (levels) =>
      must(
        w.act('set_dunning_config', {
          levels: levels.map((l, i) => ({
            level: i + 1,
            minIntervalDays: 0,
            deadlineDays: 10,
            feeMinor: 0,
            bookFee: false,
            showInterest: false,
            interestBp: 500,
            ...l,
            ...(l.feeMinor > 0 ? { bookFee: true, feeIncomeAccountId: w.accId('3600') } : {}),
          })),
        }),
        'set_dunning_config',
      ),
    item: (documentId, asOf) => {
      const res = must(w.call('list_open_items', asOf === undefined ? {} : { asOf }));
      return res.items.find((i) => i.kind === 'document' && i.documentId === documentId && i.creditedDocumentId === null);
    },
    /** The list ties to 1100, read straight off the journal. */
    ties: (asOf) => {
      const res = must(w.call('list_open_items', { asOf }));
      assert.equal(res.reconciled, true, 'the list says it ties to 1100');
      assert.equal(res.items.reduce((s, i) => s + i.baseOpenMinor, 0), receivablesBalance(store, workspaceId, asOf), 'and it does');
    },
  };
  must(w.act('vat_seed_defaults'));
  must(w.act('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }));
  must(
    w.act('set_creditor_profile', {
      creditorName: name,
      address: { street: 'Werkgasse', buildingNo: '7', zip: '9876', town: 'Beispielstadt', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
  );
  return w;
}

/** The text a reminder letter prints: the page streams, inflated where they are compressed. */
export function letterText(w, runId, debtorId) {
  const { pdf } = must(w.call('get_dunning_pdf', { runId, debtorId }), 'get_dunning_pdf');
  const raw = Buffer.from(pdf.base64, 'base64');
  let text = raw.toString('latin1');
  let from = 0;
  for (;;) {
    const at = raw.indexOf('stream\n', from);
    if (at === -1) break;
    const start = at + 'stream\n'.length;
    const end = raw.indexOf('endstream', start);
    if (end === -1) break;
    try {
      text += inflateSync(raw.subarray(start, end)).toString('latin1');
    } catch {
      /* not compressed: already in the text */
    }
    from = end + 9;
  }
  return text;
}
