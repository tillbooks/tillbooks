// Critic r2 on the lists of offers and documents: `list_documents` answers `validUntil` and `expired` for an offer.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { acceptQuote, createDocument, createQuote, listDocuments, listQuotes, reviseQuote, sendQuote } from '../../dist/core/sales/index.js';

const lines = [{ description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }];
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

function books(at) {
  const clock = fixedClock(at);
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen() };
  const open = (name) => {
    const { workspaceId } = createWorkspace(deps, { name });
    const on = (iso) => makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock(iso), ids: deps.ids });
    const ctx = on(at);
    seedTaxCodes(ctx);
    const contactId = `ct_${workspaceId}`;
    store.db
      .prepare(`INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', 'Muster AG', 'CHF', 30, ?)`)
      .run(contactId, workspaceId, at);
    return { ctx, contactId, at: on };
  };
  return { store, open };
}
const brief = (r) => must(r).documents.map((d) => [d.id, d.status, d.validUntil, d.expired]).sort();

test('both lists say the same of every offer, on the last day of the book and a minute after it, and nothing is written', () => {
  const { store, open } = books('2026-07-16T08:00:00.000Z');
  const a = open('A');
  const offer = (...then) => {
    const id = must(createQuote(a.ctx, { contactId: a.contactId, validUntil: '2026-07-31', lines })).document.id;
    for (const f of then) must(f(a.ctx, { quoteId: id }));
    return id;
  };
  offer();
  const sent = offer(sendQuote);
  offer(sendQuote, acceptQuote);
  offer(sendQuote, reviseQuote);
  must(createDocument(a.ctx, { type: 'invoice', contactId: a.contactId, lines }));
  const before = store.db.prepare('SELECT * FROM document ORDER BY id').all();
  // Zurich is two hours ahead: 21:59 UTC is still the 31st there, 22:01 UTC is the 1st.
  for (const [iso, over] of [['2026-07-31T21:59:00.000Z', false], ['2026-07-31T22:01:00.000Z', true]]) {
    const ctx = a.at(iso);
    assert.deepEqual(brief(listDocuments(ctx, { type: 'quote' })), brief(listQuotes(ctx, { includeSuperseded: true })), iso);
    const all = must(listDocuments(ctx, {})).documents;
    assert.equal(all.find((d) => d.id === sent).expired, over, iso);
    assert.deepEqual(all.filter((d) => d.expired === true).map((d) => d.id), over ? [sent] : []);
    const invoice = all.find((d) => d.type === 'invoice');
    assert.equal('expired' in invoice || 'validUntil' in invoice, false);
  }
  assert.deepEqual(store.db.prepare('SELECT * FROM document ORDER BY id').all(), before);
});

test('§H-TENANT: the list of one book holds no offer of another', () => {
  const { open } = books('2026-07-16T08:00:00.000Z');
  const a = open('A');
  const b = open('B');
  const id = must(createQuote(a.ctx, { contactId: a.contactId, validUntil: '2026-07-31', lines })).document.id;
  must(sendQuote(a.ctx, { quoteId: id }));
  assert.deepEqual(must(listDocuments(b.at('2026-09-01T08:00:00.000Z'), {})).documents, []);
});
