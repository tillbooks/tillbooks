/**
 * D236 Einkauf (slice C2), the Swiss purchase forms: two writes and two reads, defined here and spread into
 * `ACTIONS` as ONE line (the `landedCostActions` precedent), so several agents appending to the append-only
 * registry at once collide over a line rather than a block. The registry helpers arrive as a parameter, so the
 * module graph stays acyclic. Every field is camelCase and maps straight through to the engine.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { itemSetMarginScheme, evvFile, evvGet, bezugThresholdRead } from '../core/procurement/swissForms.js';
import { migrationPurchaseOrdersPlan } from '../core/migration/purchaseOrderMap.js';
import type { ActionKind } from './actionKind.js';

export interface SwissFormsActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The slice C2 verbs, in append order. */
export function swissFormsActions(h: SwissFormsActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  return [
    ctxAction(
      'item_set_margin_scheme',
      'write:reversible:internal',
      'Markiere einen Artikel für die Margenbesteuerung (D236 ek-ch-margin, MWSTG Art. 24a): marginScheme true flags the item a Sammlerstück (MWSTV Art. 48a); a purchase line of it from a supplier without a Swiss MWST number then fills the VAT code none and refuses a Vorsteuer code (tax_code_margin_scheme), through the one purchase VAT chokepoint. Flagging needs the setting purchasing.margin_scheme on (setting_off otherwise); unflagging always works. Needs the post right. Lines already written keep their code. Idempotent under idempotencyKey.',
      ctxSchema({ itemId: STR, marginScheme: BOOL, idempotencyKey: STR }, ['itemId', 'marginScheme']),
      (ctx, input) => itemSetMarginScheme(ctx, as(input)),
    ),
    ctxAction(
      'evv_file',
      'write:reversible:internal',
      'Lege die Veranlagungsverfügung ab (D236 ek-ch-evv): the BAZG customs assessment number (evvNumber) and, optionally, the E00 file holding the electronic original (fileId), filed on a goods receipt (entityKind goods_receipt) or a supplier bill (entityKind vendor_bill) as the proof of the Einfuhrsteuer. A document fact: it books nothing. One per record; filing again replaces it. A landed-cost voucher keeps its own (landed_cost_set_evv). Under purchasing.evv_check = warn a voucher or an import bill without any shows as a Pendenz. Refused: not_found (record or file not in this workspace), invalid_transition (a cancelled receipt, a void bill). Idempotent under idempotencyKey.',
      ctxSchema({ entityKind: STR, entityId: STR, evvNumber: STR, fileId: STR, idempotencyKey: STR }, ['entityKind', 'entityId', 'evvNumber']),
      (ctx, input) => evvFile(ctx, as(input)),
    ),
    ctxAction(
      'evv_get',
      'read',
      'Zeige die Veranlagungsverfügung eines Wareneingangs oder einer Lieferantenrechnung (D236 ek-ch-evv): evv is { evvId, entityKind, entityId, evvNumber, fileId, filedAt, filedBy } or null. Writes nothing.',
      ctxSchema({ entityKind: STR, entityId: STR }, ['entityKind', 'entityId']),
      (ctx, input) => evvGet(ctx, as(input)),
    ),
    ctxAction(
      'bezug_threshold_status',
      'read',
      "Zeige die Bezugsteuer-Schwelle eines Kalenderjahres (D236 ek-ch-bezug-threshold, MWSTG Art. 45 Abs. 2 lit. b): the posted bills of suppliers without a Swiss MWST number (and a country other than CH) in the year (default the current one), by supply date else bill date, in CHF base, leaving out what belongs to an import of goods (an Einfuhrsteuer code, a bill of an order whose goods were received, a bill a landed-cost voucher was made from). totalRappen, thresholdRappen (1'000'000, CHF 10'000), exceeded (more than the threshold), applies (the book is not registered for MWST), check (purchasing.bezug_threshold_check) and bills. openAdvances names the Anzahlungsrechnungen of such suppliers dated in the year and still open (openAdvancesRappen their sum), counted in no figure above: no service has come yet, and for a service the tax arises when it is paid (Art. 48 Abs. 1); an Anzahlung paid without an invoice is in list_supplier_prepayments. Writes nothing.",
      ctxSchema({ year: INT }),
      (ctx, input) => bezugThresholdRead(ctx, as(input)),
    ),
    ctxAction(
      'migration_purchase_orders_plan',
      'read',
      'Plane die Übernahme offener Bestellungen aus bexio (D236 ek-io-migrate, the G10 purchase_order mapping): orders is a list of bexio purchase orders in the shape of the published API (document_nr, contact_id, currency_id, kb_item_status_id draft | open | partly | done | cancelled, title, positions with type, article_id, text, amount, unit_price, tax_id, items_open_quantity); maps names the TILL contact, item, VAT code and currency for each bexio id (contacts, items, taxes, currencies). Returns csv in the po_import columns (order;supplier;item;description;qty;price;currency;tax_code) with only the OPEN quantity of open and partly delivered orders, history (drafts unless includeDrafts, done and cancelled orders, never carried as live orders), skipped (each line not carried and why) and counts (roundedPrices: unit prices below one Rappen rounded half up). Commit it with po_import (preview, then apply: draft orders through every PO rule). Writes nothing.',
      ctxSchema({ orders: { type: 'array' }, maps: { type: 'object' }, includeDrafts: BOOL }, ['orders']),
      (ctx, input) => migrationPurchaseOrdersPlan(ctx, as(input)),
    ),
  ];
}
