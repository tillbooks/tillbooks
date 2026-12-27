// A46 K2 (US-A46.85, the Studio Buchung): `compose_entry` carries a line's partner company through both modes, so
// the Buchung that composes through it posts the partner it shows. `expand`: an intent's partner rides the expanded
// line of its own account, never a VAT leg, and the gate judges it as `post_entry` does. `decompose`: a stored
// partner comes back on the intent and the entry still round-trips. A request without a partner answers exactly as
// before (no partner key anywhere). Every company, account and amount is invented.
//
// Mutants proven 20.12.2026 (dist, run once, red, restored): the intent's partner dropped on expand (bites 1 and 3);
// the stored partner dropped on decompose (bite 2).
import test from 'node:test';
import assert from 'node:assert/strict';

import { call } from './fixture.mjs';
import { STUDIO, icWorld, accountId, post } from './k2-fixture.mjs';

const compose = (w, input) => call(STUDIO(w.deps), 'compose_entry', { workspaceId: w.P, ...input });

test('expand: the intent partner rides its own account line, and the gate judges it', () => {
  const w = icWorld();
  const ic = accountId(w.deps, w.P, '1140');
  const bank = accountId(w.deps, w.P, '1020');
  const r = compose(w, {
    mode: 'expand',
    date: '2026-07-01',
    lines: [
      { account: ic, side: 'debit', amount: 480000, gross: true, partner: w.S },
      { account: bank, side: 'credit', amount: 480000, gross: true },
    ],
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.composed, true);
  assert.equal(r.verdict.ok, true, JSON.stringify(r.verdict));
  assert.equal(r.lines.find((l) => l.account === ic)?.partner, w.S);
  assert.equal(r.lines.filter((l) => 'partner' in l).length, 1);
  // A partner outside the group is the gate's refusal, as on post_entry.
  const outside = compose(w, {
    mode: 'expand',
    date: '2026-07-01',
    lines: [
      { account: ic, side: 'debit', amount: 100, gross: true, partner: 'ws_nowhere' },
      { account: bank, side: 'credit', amount: 100, gross: true },
    ],
  });
  assert.equal(outside.verdict.error, 'unknown_partner', JSON.stringify(outside.verdict));
  // An empty partner is a shape refusal, never a stored blank.
  const blank = compose(w, { mode: 'expand', date: '2026-07-01', lines: [{ account: ic, side: 'debit', amount: 100, gross: true, partner: '' }] });
  assert.equal(blank.ok, false);
  assert.equal(blank.error, 'invalid_input');
});

test('decompose: a posted partner comes back on the intent, and the entry round-trips', () => {
  const w = icWorld();
  const posted = post(w.deps, w.P, { debit: '1140', credit: '1020', amount: 480000, key: 'cp-1', partner: w.S });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  const r = compose(w, { mode: 'decompose', entryId: posted.entryId });
  assert.equal(r.ok, true, JSON.stringify(r));
  const ic = accountId(w.deps, w.P, '1140');
  assert.equal(r.lines.find((l) => l.account === ic)?.partner, w.S);
  assert.equal(r.intent.find((l) => l.account === ic)?.partner, w.S);
  assert.equal(r.roundTrips, true);
});

test('no partner: the answers carry no partner key (byte-identical to before)', () => {
  const w = icWorld();
  const bank = accountId(w.deps, w.P, '1020');
  const ic = accountId(w.deps, w.P, '1140');
  const r = compose(w, {
    mode: 'expand',
    date: '2026-07-01',
    lines: [
      { account: ic, side: 'debit', amount: 100, gross: true },
      { account: bank, side: 'credit', amount: 100, gross: true },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(JSON.stringify(r).includes('partner'), false);
  const posted = post(w.deps, w.P, { debit: '1140', credit: '1020', amount: 100, key: 'cp-2' });
  const d = compose(w, { mode: 'decompose', entryId: posted.entryId });
  assert.equal(JSON.stringify(d).includes('partner'), false);
  assert.equal(d.roundTrips, true);
});
