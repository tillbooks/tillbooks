// @ts-nocheck
/**
 * D234 slice W0: one synthetic book for the Mandat and Serie money-path suites (Atelier Feldmann GmbH, invented
 * customers, items and hours). A VAT-registered effektiv book with the seeded codes by default; `registered:
 * false` gives a book that is not registered. The clock is movable, so a suite can bill a period and then let
 * time pass. Every call runs through the registry, as the person `user_1`.
 */
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { createItem } from '../../dist/core/sales/index.js';
import { workspaceIn, accountId } from '../sales/line-fill-support.mjs';

export function w0World(opts = {}) {
  const state = { t: opts.at ?? '2026-07-16T09:00:00.000Z' };
  const clock = { now: () => state.t };
  const ids = opts.ids ?? sequenceIdGen();
  const store = opts.store ?? new SqliteStore({ clock });
  const ctx = workspaceIn(store, ids, clock, opts.name ?? 'Atelier Feldmann GmbH');
  if (opts.registered === false) store.db.prepare('UPDATE workspace SET vat_registered = 0 WHERE id = ?').run(ctx.workspaceId);
  const tag = opts.tag ?? 'w0';
  const call = (verb, input) => getAction(verb).run(ctx, { workspaceId: ctx.workspaceId, ...input });
  const contact = call('create_contact', {
    partyRole: 'customer',
    name: 'Gärtnerei Lindenhof',
    ...(opts.lang !== undefined ? { lang: opts.lang } : {}),
    idempotencyKey: `${tag}-c`,
  });
  assert.equal(contact.ok, true, JSON.stringify(contact));
  const project = call('project_create', { name: 'Gartenpflege', contactId: contact.contact.id, idempotencyKey: `${tag}-p` });
  assert.equal(project.ok, true, JSON.stringify(project));
  const rate = call('rate_card_upsert', { scope: 'default', rateMinor: opts.rateMinor ?? 16000, validFrom: '2023-01-01', idempotencyKey: `${tag}-r` });
  assert.equal(rate.ok, true, JSON.stringify(rate));
  return { store, ctx, ids, state, call, tag, workspaceId: ctx.workspaceId, contactId: contact.contact.id, projectId: project.project.id };
}

let seq = 0;

/** A service item on an account (3400 by default) with an optional default code. */
export function serviceItem(w, { name = 'Gartenberatung', code = 'UST81', account = '3400', currency } = {}) {
  seq += 1;
  const r = createItem(w.ctx, {
    name,
    defaultUnitPriceMinor: 12000,
    ...(code !== null ? { defaultTaxCode: code } : {}),
    revenueAccountId: accountId(w.ctx, account),
    ...(currency !== undefined ? { currency } : {}),
    idempotencyKey: `${w.tag}-item-${seq}`,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.item.id;
}

/** A Mandat on the world's project (monthly CHF 2'500, 1 h included, from 1.6.2026 unless overridden). */
export function mandat(w, extra = {}) {
  seq += 1;
  const res = w.call('retainer_create', {
    contactId: w.contactId,
    projectId: w.projectId,
    period: 'monthly',
    feeRappen: 250000,
    includedHours: 1,
    rollover: false,
    startsOn: '2026-06-01',
    taxCode: 'UST81',
    idempotencyKey: `${w.tag}-m-${seq}`,
    ...extra,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.retainer.id;
}

/** Log a finished entry on a day, submit its month, approve it; returns the entry id. */
export function approvedEntry(w, minutes, day = '2026-06-10') {
  seq += 1;
  const s = `${w.tag}-e${seq}`;
  const logged = w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: `${day}T09:00:00.000Z`, minutes, idempotencyKey: `${s}-log` });
  assert.equal(logged.ok, true, JSON.stringify(logged));
  const sub = w.call('time_submit', { period: day.slice(0, 7), idempotencyKey: `${s}-sub` });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  const app = w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: `${s}-app` });
  assert.equal(app.ok, true, JSON.stringify(app));
  return logged.entry.id;
}

export const count = (w, sql, ...p) => w.store.db.prepare(sql).get(w.workspaceId, ...p).n;
export const invoiceCount = (w) => count(w, "SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'");
export const drawCount = (w) => count(w, 'SELECT COUNT(*) AS n FROM retainer_draws WHERE workspace_id = ?');
export const linesOf = (w, documentId) =>
  w.store.db
    .prepare('SELECT position, item_id, description, quantity_milli, unit_price_minor, tax_code, supply_date FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, documentId);

/** Issue a draft as the person and return the posted entry's lines with their account numbers. */
export function issueAndLines(w, invoiceId, key) {
  const issued = w.call('issue_invoice', { invoiceId, idempotencyKey: key });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  return w.store.db
    .prepare(
      `SELECT a.number AS number, l.debit_minor AS debit, l.credit_minor AS credit, l.tax_code AS tax_code, l.tax_amount_minor AS tax
         FROM document d JOIN journal_line l ON l.entry_id = d.posted_entry_id JOIN account a ON a.id = l.account_id
        WHERE d.workspace_id = ? AND d.id = ? ORDER BY a.number`,
    )
    .all(w.workspaceId, invoiceId);
}
