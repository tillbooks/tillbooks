// @ts-check
/**
 * D303 Insights: one synthetic book for the suites, invented from scratch (no real export, no real name).
 *
 * Two years of a small Swiss GmbH on the shipped KMU chart: cash sales, material, wages, rent, interest, an
 * Erlösminderung, a depreciation in December, three invoices to invented customers (one paid), a reversal, and the
 * Bankkonto on 1020. Every posting goes through the real verbs (`post_entry`, `reverse_entry`, A13's invoices).
 * The book's day is 20.12.2026.
 */

import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { createContact } from '../../dist/core/sales/index.js';
import { setup, issueInvoice } from '../payments/support.mjs';

export const TODAY_ISO = '2026-12-20T10:00:00.000Z';

/** Synthetic monthly figures in Rappen (base CHF), varied so no two months are alike. */
function monthly(i) {
  return {
    sale: 1800000 + ((i * 137000) % 900000),
    material: 420000 + ((i * 53000) % 210000),
    wages: 610000 + (i % 3) * 15000,
    rent: 240000,
    interest: 3500 + (i % 4) * 700,
  };
}

/**
 * The world: `t` from the payments fixture (ctx with actor user_1, VAT effektiv), `call` through the registry as
 * the Studio person, and the ids the suites look for.
 */
export function world() {
  const t = setup({ at: TODAY_ISO });
  const deps = { ...t.deps, clock: fixedClock(TODAY_ISO), actor: 'studio', embedder: /** @type {true} */ (true) };
  const call = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input = {}) =>
    /** @type {any} */ (getAction(name)).run(deps, { workspaceId: t.workspaceId, ...input });
  const acc = t.acc;
  let n = 0;
  /** @param {string} date @param {string} text @param {[string, number, number][]} lines */
  const post = (date, text, lines) => {
    n += 1;
    const r = call('post_entry', {
      date,
      description: text,
      source: 'manual',
      idempotencyKey: `ins-${n}`,
      lines: lines.map(([num, debit, credit]) => (debit > 0 ? { account: acc(num), debit } : { account: acc(num), credit })),
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.entryId;
  };

  const bank = call('create_bank_account', { name: 'Geschäftskonto', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: acc('1020'), idempotencyKey: 'ins-bank' });
  assert.equal(bank.ok, true, JSON.stringify(bank));

  post('2025-01-02', 'Einlage Stammkapital', [['1020', 5000000, 0], ['2800', 0, 5000000]]);
  let wrong = '';
  for (let y = 2025; y <= 2026; y += 1) {
    for (let m = 1; m <= 12; m += 1) {
      if (y === 2026 && m === 12) continue; // December 2026 is booked below, up to the 15th
      const mm = String(m).padStart(2, '0');
      const f = monthly(y * 12 + m);
      post(`${y}-${mm}-05`, 'Barverkauf Werkstatt', [['1020', f.sale, 0], ['3200', 0, f.sale]]);
      post(`${y}-${mm}-08`, 'Holz und Beschläge', [['4000', f.material, 0], ['1020', 0, f.material]]);
      post(`${y}-${mm}-25`, 'Löhne', [['5000', f.wages, 0], ['1020', 0, f.wages]]);
      post(`${y}-${mm}-01`, 'Miete Werkstatt', [['6000', f.rent, 0], ['1020', 0, f.rent]]);
      post(`${y}-${mm}-28`, 'Kontozins und Spesen', [['6900', f.interest, 0], ['1020', 0, f.interest]]);
      if (m === 6) post(`${y}-06-30`, 'Rabatt Stammkunde', [['3800', 45000, 0], ['1020', 0, 45000]]);
      if (y === 2026 && m === 3) wrong = post('2026-03-12', 'Fehlbuchung Material', [['4000', 99900, 0], ['1020', 0, 99900]]);
    }
  }
  post('2026-12-05', 'Barverkauf Werkstatt', [['1020', 2100000, 0], ['3200', 0, 2100000]]);
  post('2026-12-08', 'Holz und Beschläge', [['4000', 515000, 0], ['1020', 0, 515000]]);
  post('2026-12-15', 'Abschreibung Maschinen', [['6800', 180000, 0], ['1500', 0, 180000]]);
  post('2025-12-15', 'Abschreibung Maschinen', [['6800', 160000, 0], ['1500', 0, 160000]]);
  post('2025-03-01', 'Kauf Hobelmaschine', [['1500', 1200000, 0], ['1020', 0, 1200000]]);
  const reversed = call('reverse_entry', { entryId: wrong, date: '2026-03-20', idempotencyKey: 'ins-rev' });
  assert.equal(reversed.ok, true, JSON.stringify(reversed));

  /** @param {string} name @param {string} key */
  const customer = (name, key) => {
    const c = createContact(t.ctx, { partyRole: 'customer', name, idempotencyKey: key });
    assert.equal(c.ok, true, JSON.stringify(c));
    return /** @type {any} */ (c).contact.id;
  };
  const sonnenberg = customer('Atelier Sonnenberg GmbH', 'ins-c1');
  const weiher = customer('Kiosk am Weiher', 'ins-c2');
  const rhein = customer('Velowerk Rhein AG', 'ins-c3');
  const invoices = [
    issueInvoice(t.at('2026-04-10T09:00:00.000Z'), { contactId: sonnenberg, netMinor: 850000, key: 'ins-i1', dueDate: '2026-05-10' }),
    issueInvoice(t.at('2026-09-02T09:00:00.000Z'), { contactId: weiher, netMinor: 120000, key: 'ins-i2', dueDate: '2026-10-02' }),
    issueInvoice(t.at('2026-11-20T09:00:00.000Z'), { contactId: rhein, netMinor: 2400000, key: 'ins-i3', dueDate: '2026-12-20' }),
    issueInvoice(t.at('2026-02-14T09:00:00.000Z'), { contactId: sonnenberg, netMinor: 310000, key: 'ins-i4', dueDate: '2026-03-14' }),
  ];
  return { t, deps, call, acc, ctx: t.ctx, store: t.store, workspaceId: t.workspaceId, invoices, customers: { sonnenberg, weiher, rhein } };
}

/** Every row of every table, for "a read writes nothing". */
export function census(store) {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  return tables.map((/** @type {any} */ t) => `${t.name}:${store.db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get().n}`).join('|');
}
