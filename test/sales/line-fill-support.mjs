// @ts-nocheck
/**
 * D00 S1: one synthetic book for the line-fill suites (Atelier Feldmann GmbH, invented customers and items).
 * A VAT-registered effektiv book with the seeded codes, two customers (one with a dated contact price list),
 * and items on four revenue accounts.
 */

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { createContact, createItem, upsertPriceList, setPriceListPrice } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

export const AT = '2026-07-16T09:00:00.000Z';

export function accountId(ctx, number) {
  return ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number).id;
}

/** A context in a NEW workspace of `store`, so two books can share one database (the §H-TENANT tests). */
export function workspaceIn(store, ids, clock, name) {
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  return ctx;
}

export function book(opts = {}) {
  const clockState = { t: opts.at ?? AT };
  const clock = { now: () => clockState.t };
  const ids = opts.ids ?? sequenceIdGen();
  const store = opts.store ?? new SqliteStore({ clock });
  const ctx = workspaceIn(store, ids, clock, opts.name ?? 'Atelier Feldmann GmbH');
  const tag = opts.tag ?? 'a';
  const listed = createContact(ctx, { partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: `${tag}-c-listed` }).contact.id;
  const plain = createContact(ctx, { partyRole: 'customer', name: 'Bäckerei Sonnenberg', idempotencyKey: `${tag}-c-plain` }).contact.id;
  const item = (name, price, code, number, extra = {}) => {
    const r = createItem(ctx, {
      name,
      defaultUnitPriceMinor: price,
      ...(code !== null ? { defaultTaxCode: code } : {}),
      revenueAccountId: accountId(ctx, number),
      idempotencyKey: `${tag}-i-${name}`,
      ...extra,
    });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.item.id;
  };
  const coded = item('Gartenplanung', 12000, 'UST81', '3400');
  const uncoded = item('Pflanzerde', 5000, null, '3200');
  const euro = item('Messestand Basel', 10000, 'UST81', '3400', { currency: 'EUR' });
  const list = upsertPriceList(ctx, { name: 'Lindenhof', contactId: listed, idempotencyKey: `${tag}-pl` }).priceList.id;
  setPriceListPrice(ctx, { priceListId: list, itemId: coded, priceMinor: 9000, validFrom: '2026-01-01', idempotencyKey: `${tag}-pl-1` });
  setPriceListPrice(ctx, { priceListId: list, itemId: coded, priceMinor: 7000, validFrom: '2026-08-01', idempotencyKey: `${tag}-pl-2` });
  return { store, ctx, ids, clock, clockState, listed, plain, coded, uncoded, euro, item, list };
}

/** A tax code row of any kind, written directly (a test fixture; `vat_set_code` would also do). */
export function addTaxCode(ctx, code, kind, rateBp = 0) {
  ctx.store.db
    .prepare(`INSERT INTO tax_code (id, workspace_id, code, kind, rate_bp, esa_form_line, label, active) VALUES (?, ?, ?, ?, ?, '000', ?, 1)`)
    .run(`tx_${code}_${ctx.workspaceId}`, ctx.workspaceId, code, kind, rateBp, code);
}

let settingSeq = 0;
/** Set a workspace setting through the real verb, as the person (both S1 keys are changed by a person). */
export function setSetting(ctx, key, value) {
  settingSeq += 1;
  const r = settingsSet(ctx, { key, value, idempotencyKey: `set-${key}-${settingSeq}` });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
}

export const count = (ctx, sql, ...p) => ctx.store.db.prepare(sql).get(ctx.workspaceId, ...p).n;
export const documentRows = (ctx) => count(ctx, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?');
export const lineRows = (ctx) => count(ctx, 'SELECT COUNT(*) AS n FROM document_line WHERE workspace_id = ?');
