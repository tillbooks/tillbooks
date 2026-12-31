/**
 * A fresh book in memory for the year-end tests, driven through the same registry the MCP tools and the REST twins use.
 *
 * Every figure in it is invented. Moved here from the benchmark's probes (`books-a.mjs`, 23.12.2026), so that each of
 * its reproductions stands as a test.
 */

import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';

/** Francs (or euros) to Rappen. */
export const c = (n) => Math.round(n * 100);

/** `at` is the day it is in the book, `fiscalYearStart` MM-DD. `beside` puts a second workspace into the store of a first. */
export function book({ at = '2027-02-15', fiscalYearStart, legalForm = 'gmbh', beside } = {}) {
  let today = `${at}T09:00:00.000Z`;
  const clock = { now: () => today };
  const store = beside?.store ?? new SqliteStore({ clock });
  const ids = beside?.deps.ids ?? sequenceIdGen();
  const deps = { store, clock, ids, actor: 'studio', embedder: true };
  const key = () => ids.next('ye');
  const raw = (name, input, actor) => {
    const action = getAction(name);
    assert.ok(action !== undefined, `no verb ${name}`);
    return action.run(actor === undefined ? deps : { ...deps, actor }, input);
  };
  const created = raw('create_workspace', { name: 'Jahresend Muster GmbH', idempotencyKey: key(), ...(fiscalYearStart === undefined ? {} : { fiscalYearStart }) });
  assert.equal(created.ok, true, JSON.stringify(created));
  const workspaceId = created.workspaceId;
  const b = {
    workspaceId,
    deps,
    store,
    db: store.db,
    /** Move the book to another day. */
    goTo: (day) => {
      today = `${day}T09:00:00.000Z`;
    },
    /** Call a verb and hand back whatever it answers. */
    call: (name, input = {}) => raw(name, { workspaceId, idempotencyKey: key(), ...input }),
    callAs: (actor, name, input = {}) => raw(name, { workspaceId, idempotencyKey: key(), ...input }, actor),
    /** Call a verb that has to work for the test to mean anything. */
    must: (name, input = {}) => {
      const res = b.call(name, input);
      assert.equal(res.ok, true, `${name}: ${JSON.stringify(res).slice(0, 600)}`);
      return res;
    },
    acc: (number) => {
      const row = store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number);
      assert.ok(row !== undefined, `no account ${number}`);
      return row.id;
    },
    /** Debit one account, credit another. */
    entry: (date, debit, credit, amount, more = {}) => ({
      date,
      source: 'manual',
      description: 'Test',
      lines: [{ account: b.acc(debit), debit: c(amount) }, { account: b.acc(credit), credit: c(amount) }],
      ...more,
    }),
    post: (date, debit, credit, amount, more) => b.must('post_entry', b.entry(date, debit, credit, amount, more)),
    /** Debit less credit of an account in Rappen, up to a day, straight from the lines. */
    net: (number, asOf = '9999-12-31') =>
      store.db
        .prepare(
          `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
             FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
            WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = ? AND e.date <= ?`,
        )
        .get(workspaceId, number, asOf).net,
    rate: (rate, asOf) => b.must('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual', method: 'daily' }),
    /** Every posted entry and line, as one comparable string: append-only means what stood before stays. */
    journal: () =>
      JSON.stringify(
        store.db
          .prepare(
            `SELECT e.id, e.date, e.status, e.source, l.id AS lineId, l.account_id, l.base_debit_minor, l.base_credit_minor, l.tax_code
               FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
              WHERE e.workspace_id = ? AND e.status = 'posted' ORDER BY e.rowid, l.rowid`,
          )
          .all(workspaceId),
      ),
    /** The engine's own context, with the real period port. */
    context: () => makeContext(store, { workspaceId, actor: 'studio', clock, ids: deps.ids, ...ledgerPorts({ store, workspaceId, ids: deps.ids }) }),
  };
  if (legalForm !== undefined) b.must('update_company_profile', { legalForm });
  return b;
}
