/** The invented book the «als bezahlt markiert» suites share. Synthetic by construction: company, sums and dates are made up. */
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';

export const must = (r, l = 'result') => {
  assert.equal(r.ok, true, `${l}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
};

export function world({ created = '2026-01-05T08:00:00.000Z', at = '2026-12-23T09:00:00.000Z', method = 'effektiv', timing = 'soll', store = undefined, ids = sequenceIdGen(), name = 'Beispiel Werkstatt GmbH' } = {}) {
  const db = store ?? new SqliteStore({ clock: fixedClock(created) });
  const w = { store: db, ids, now: at, n: 0 };
  const deps = (when, actor = 'studio') => ({ store: db, clock: fixedClock(when), ids, actor });
  const { workspaceId } = must(getAction('create_workspace').run(deps(created), { name, idempotencyKey: `ws-${ids.next('k')}` }));
  w.workspaceId = workspaceId;
  // Every call is a second later: what is said and what is booked have an order.
  w.tick = () => (w.now = new Date(Date.parse(w.now) + 1000).toISOString());
  w.deps = (actor) => deps(w.tick(), actor);
  w.call = (verb, input = {}, actor = 'studio') => getAction(verb).run(w.deps(actor), { workspaceId, ...input });
  const key = () => `k-${(w.n += 1)}`;
  if (method !== 'none') must(w.call('vat_configure', { method, timing, registered: true, idempotencyKey: 'cfg', ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}) }));
  const accounts = must(w.call('list_accounts')).accounts;
  w.acc = (n) => accounts.find((a) => a.number === n)?.id ?? n;
  /** Lines as [account, minor (+ debit, - credit), tax code?]. */
  w.book = (date, lines) =>
    must(w.call('post_entry', { date, description: 'Beispiel', source: 'manual', idempotencyKey: key(), lines: lines.map(([n, m, c]) => ({ account: w.acc(n), ...(m > 0 ? { debit: m } : { credit: -m }), ...(c ? { taxCode: c } : {}) })) }), date).entryId;
  /** A cash sale of `net` Rappen with 8.1 %. */
  w.sale = (d, net) => w.book(d, [['1000', net + Math.round(net * 0.081)], ['3200', -net, 'UST81'], ['2200', -Math.round(net * 0.081)]]);
  w.buy = (d, net) => w.book(d, [['1500', net, 'VST-M'], ['1170', Math.round(net * 0.081)], ['1020', -net - Math.round(net * 0.081)]]);
  w.pay = (d, m, on = '2200') => w.book(d, [[on, m], ['1020', -m]]);
  w.storno = (entryId, date) => must(w.call('reverse_entry', { entryId, date, idempotencyKey: key() }), 'reverse').reversalId;
  w.open = (asOf, lines) => must(w.call('set_opening_balances', { asOf, lines: lines.map(([n, m]) => ({ account: w.acc(n), ...(m > 0 ? { debitMinor: m } : { creditMinor: -m }) })), idempotencyKey: key() }), 'opening');
  w.file = (...periods) => periods.forEach((period) => must(w.call('vat_mark_filed', { period, idempotencyKey: key() }), period));
  w.mark = (period, more = {}, actor = 'studio') => w.call('vat_mark_paid', { period, idempotencyKey: key(), ...more }, actor);
  w.of = (period) => must(w.call('vat_periods', { year: period.slice(0, 4), withPaid: true })).periods.find((p) => p.label === period).payment;
  w.marked = (...periods) => periods.filter((p) => w.of(p).marked);
  w.tile = (more = {}) => w.call('dashboard_tile', { tile: 'mwst_due', from: '2026-12-01', to: '2026-12-31', ...more }).tile;
  /** [period, sum, without a tax code] of the tile. */
  w.face = (more) => ((t) => [t.detail.period, t.valueRappen, t.detail.withoutTaxCodeMinor])(w.tile(more));
  w.waiting = () => w.tile().detail.unmarked.map((p) => p.period);
  w.returned = (start, end) => ((r) => (r.ok ? r.payableMinor - r.creditMinor : null))(w.call('vat_return', { periodStart: start, periodEnd: end }));
  w.rows = () => db.db.prepare('SELECT * FROM vat_paid_mark WHERE workspace_id = ? ORDER BY rowid').all(workspaceId);
  return w;
}
