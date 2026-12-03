/**
 * C02 S5.9 (slice S5a, D232): the portal shows the customer what he picks from, and his picks are
 * validated server-side. `portal_resolve` lists every position (options marked), the required total
 * with VAT and gross, the options apart; `portal_quote_accept.pickedOptions` goes through C02's own
 * `acceptQuote`, so a position the quote lacks, a required line, a foreign token and a replay behave
 * exactly as on the operator face. Fixtures are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const callFor = (deps, workspaceId) => (name, input) => getAction(name).run(deps, { workspaceId, ...input });
const tokenCall = (deps, name, input) => getAction(name).run(deps, input);

let seq = 0;
const k = (p) => `${p}-${(seq += 1)}`;

/** A workspace with a sent quote and a live grant. Pass `deps` to add a SECOND workspace to the same store. */
function world(deps = freshDeps(), name = 'Acme GmbH') {
  const { workspaceId } = mintWorkspace(deps, name, k('ws'));
  const call = callFor(deps, workspaceId);
  call('vat_seed_defaults', {});
  const c = call('create_contact', {
    partyRole: 'customer',
    name: 'Atelier Feldmann GmbH',
    address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' },
    email: 'atelier@example.ch',
    idempotencyKey: k('c'),
  });
  assert.equal(c.ok, true, JSON.stringify(c));
  const contactId = c.contact.id;
  const q = call('quotes_create', {
    contactId,
    validUntil: '2027-01-31',
    lines: [
      { description: 'Website', unitPriceMinor: 300000, taxCode: 'UST81' },
      { description: 'Option: Hosting', unitPriceMinor: 24000, taxCode: 'UST81', optional: true },
    ],
    idempotencyKey: k('q'),
  });
  assert.equal(q.ok, true, JSON.stringify(q));
  const quoteId = q.document.id;
  assert.equal(call('quotes_send', { quoteId, idempotencyKey: k('s') }).ok, true);
  const g = call('portal_grant_create', { contactId, scopes: [{ kind: 'quote', id: quoteId }], expiresAt: '2027-01-31', idempotencyKey: k('g') });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(call('portal_grant_send', { grantId: g.grantId, confirmed: true, idempotencyKey: k('gs') }).ok, true);
  return { deps, workspaceId, call, contactId, quoteId, token: g.tokenOnce };
}

test('S5.9: portal_resolve lists the positions, the required total with VAT and the options apart', () => {
  const { deps, token, quoteId } = world();
  const r = tokenCall(deps, 'portal_resolve', { token });
  assert.equal(r.ok, true, JSON.stringify(r));
  const q = r.quotes.find((x) => x.id === quoteId);
  assert.equal(q.totalMinor, 300000, 'S5.4: the option counts in no total');
  assert.equal(q.vatMinor, 24300);
  assert.equal(q.grossMinor, 324300);
  assert.equal(q.optionsTotalMinor, 24000);
  assert.deepEqual(q.lines.map((l) => [l.position, l.optional]), [[1, false], [2, true]]);
  assert.equal(q.acceptedTotalMinor, undefined);
});

test('S5.9: the portal accept takes the picks; the result echoes the accepted total and gross', () => {
  const { deps, call, token, quoteId } = world();
  const a = tokenCall(deps, 'portal_quote_accept', { token, quoteId, pickedOptions: [2], idempotencyKey: 'pa' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.acceptedTotalMinor, 324000);
  assert.equal(a.acceptedGrossMinor, 350244);
  const view = call('quotes_get', { quoteId });
  assert.deepEqual(view.figures.accepted.pickedOptions, [2]);
  // A replay with the same key returns the first result and writes nothing.
  const again = tokenCall(deps, 'portal_quote_accept', { token, quoteId, pickedOptions: [], idempotencyKey: 'pa' });
  assert.equal(again.ok, true);
  assert.equal(again.acceptedTotalMinor, 324000);
  assert.deepEqual(call('quotes_get', { quoteId }).figures.accepted.pickedOptions, [2]);
  const resolved = tokenCall(deps, 'portal_resolve', { token }).quotes.find((x) => x.id === quoteId);
  assert.equal(resolved.acceptedTotalMinor, 324000);
});

test('S5.9: picks are validated server-side; a foreign token cannot accept', () => {
  const { deps, call, token, quoteId } = world();
  assert.equal(tokenCall(deps, 'portal_quote_accept', { token, quoteId, pickedOptions: [5] }).error, 'unknown_position');
  assert.equal(tokenCall(deps, 'portal_quote_accept', { token, quoteId, pickedOptions: [1] }).error, 'invalid_input');
  assert.equal(call('quotes_get', { quoteId }).document.status, 'sent', 'a refused accept changes nothing');
  // A live token of a SECOND workspace in the SAME store cannot reach this quote.
  const other = world(deps, 'Zweite GmbH');
  const foreign = tokenCall(deps, 'portal_quote_accept', { token: other.token, quoteId, pickedOptions: [2] });
  assert.equal(foreign.ok, false);
  assert.equal(call('quotes_get', { quoteId }).document.status, 'sent');
  // ... and that token still works on its own quote, so the refusal is the fence, not a dead token.
  assert.equal(tokenCall(deps, 'portal_quote_accept', { token: other.token, quoteId: other.quoteId, idempotencyKey: 'own' }).ok, true);
});
