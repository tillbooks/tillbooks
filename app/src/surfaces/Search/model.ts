/**
 * G07's Studio-side kind metadata.
 *
 * MIRRORED, NOT INVENTED: `SEARCHABLE_KIND_IDS` restates `SEARCHABLE_KIND_IDS` in
 * `src/core/search/registry.ts`, and `test/style/studio-mirrors-engine-enums.test.mjs` holds the
 * two equal as sets, so a kind added to the engine roster reddens the gate until this file and the
 * display map below learn it. The browser deliberately does not import engine code (better-sqlite3
 * is native and Node-only), which is why the mirror exists at all.
 *
 * `readCapability` is the COURTESY half of US-G07.3's rights-filtered scope chips: the engine is
 * the enforcement (a refused kind is silently absent from results), this map only keeps a chip the
 * actor cannot use off the screen. The values restate each kind's registry row.
 *
 * `icon` reuses each kind's OWN rail glyph (spec §6: never a bespoke G07 icon set). The two kinds
 * whose surfaces share a glyph (sales orders ride `documents`, purchase orders ride `bills` in the
 * rail) reuse exactly those shared glyphs here too.
 */
import type { NavIconName } from '../../app/nav';
import { accountEntriesHref, assetHref, bankLineHref, billHref, contactHref, dealHref, documentHref, entryHref, itemHref, projectHref, proposalHref, purchaseOrderHref, salesOrderHref, taskHref, turnoverDayHref } from '../../lib/addresses';

export const SEARCHABLE_KIND_IDS = [
  'contact',
  'item',
  'document',
  'project',
  'deal',
  'task',
  'vendor_bill',
  'sales_order',
  'po',
  'asset',
  // D212 phase C (D216 W2): the records, found by an amount, a date or a word.
  'bank_line',
  'journal_entry',
  'account',
  'bank_rule',
  'settlement_event',
  'vorschlag',
  'employee',
  'retainer',
  'recurring_schedule',
] as const;

export type SearchableKind = (typeof SEARCHABLE_KIND_IDS)[number];

export interface KindDisplay {
  labelKey: string;
  icon: NavIconName;
  readCapability: string;
}

export const KIND_DISPLAY: Record<SearchableKind, KindDisplay> = {
  contact: { labelKey: 'search.kind.contact', icon: 'contacts', readCapability: 'read_master_data' },
  item: { labelKey: 'search.kind.item', icon: 'items', readCapability: 'read_master_data' },
  document: { labelKey: 'search.kind.document', icon: 'documents', readCapability: 'read_sales' },
  project: { labelKey: 'search.kind.project', icon: 'projects', readCapability: 'read_master_data' },
  deal: { labelKey: 'search.kind.deal', icon: 'deals', readCapability: 'deals.read' },
  task: { labelKey: 'search.kind.task', icon: 'tasks', readCapability: 'tasks.read' },
  vendor_bill: { labelKey: 'search.kind.vendor_bill', icon: 'bills', readCapability: 'read_books' },
  sales_order: { labelKey: 'search.kind.sales_order', icon: 'documents', readCapability: 'read_sales' },
  po: { labelKey: 'search.kind.po', icon: 'bills', readCapability: 'read_master_data' },
  asset: { labelKey: 'search.kind.asset', icon: 'items', readCapability: 'read_master_data' },
  bank_line: { labelKey: 'search.kind.bank_line', icon: 'reconciliation', readCapability: 'read_sales' },
  journal_entry: { labelKey: 'search.kind.journal_entry', icon: 'journal', readCapability: 'read_books' },
  account: { labelKey: 'search.kind.account', icon: 'accounts', readCapability: 'read_books' },
  bank_rule: { labelKey: 'search.kind.bank_rule', icon: 'automations', readCapability: 'read_sales' },
  settlement_event: { labelKey: 'search.kind.settlement_event', icon: 'payments', readCapability: 'read_books' },
  vorschlag: { labelKey: 'search.kind.vorschlag', icon: 'agent', readCapability: 'read_books' },
  employee: { labelKey: 'search.kind.employee', icon: 'personal', readCapability: 'hr.read' },
  retainer: { labelKey: 'search.kind.retainer', icon: 'recurring', readCapability: 'billing.read' },
  recurring_schedule: { labelKey: 'search.kind.recurring_schedule', icon: 'recurring', readCapability: 'read_sales' },
};

/** The kinds called by a number: the engine names their customer or supplier beside it (`snippet`). */
export const PAPER_KINDS: ReadonlySet<SearchableKind> = new Set(['document', 'vendor_bill', 'sales_order', 'po']);

/** One result row, as `search_global` answers it. Parsed defensively at the read site. */
export interface SearchHit {
  entityKind: SearchableKind;
  entityId: string;
  title: string;
  snippet?: string;
  matchedVia: 'field' | 'custom_field';
  route: string;
  /** D212 phase C: a record's own day (ISO), signed amount and currency, when the engine sends them. */
  date?: string;
  amountMinor?: number;
  currency?: string;
}

const OPENS: Partial<Record<SearchableKind, (id: string) => string>> = {
  contact: contactHref,
  item: itemHref,
  document: documentHref,
  project: projectHref,
  deal: dealHref,
  task: taskHref,
  vendor_bill: billHref,
  sales_order: salesOrderHref,
  po: purchaseOrderHref,
  asset: assetHref,
  bank_line: bankLineHref,
  journal_entry: entryHref,
  vorschlag: proposalHref,
};

/** Where a hit opens: the record itself. An account opens its bookings, turnover its day; a bank rule has no address of its own yet. */
export function hitHref(hit: SearchHit): string {
  const opens = OPENS[hit.entityKind];
  if (opens !== undefined) return opens(hit.entityId);
  const number = hit.entityKind === 'account' ? /^\S+/.exec(hit.title)?.[0] : undefined;
  if (number !== undefined) return accountEntriesHref(number);
  return hit.entityKind === 'settlement_event' && hit.date !== undefined ? turnoverDayHref(hit.date) : hit.route;
}

/** Narrow an unknown payload row to a hit this surface can render. */
export function parseHit(row: unknown): SearchHit | null {
  const r = row as Record<string, unknown> | null;
  if (r === null || typeof r !== 'object') return null;
  if (typeof r.entityId !== 'string' || typeof r.title !== 'string' || typeof r.route !== 'string') return null;
  const kind = r.entityKind;
  if (typeof kind !== 'string' || !(SEARCHABLE_KIND_IDS as readonly string[]).includes(kind)) return null;
  const hit: SearchHit = {
    entityKind: kind as SearchableKind,
    entityId: r.entityId,
    title: r.title,
    matchedVia: r.matchedVia === 'custom_field' ? 'custom_field' : 'field',
    route: r.route,
  };
  if (typeof r.snippet === 'string') hit.snippet = r.snippet;
  if (typeof r.date === 'string') hit.date = r.date;
  if (typeof r.amountMinor === 'number' && Number.isSafeInteger(r.amountMinor)) hit.amountMinor = r.amountMinor;
  if (typeof r.currency === 'string') hit.currency = r.currency;
  return hit;
}

export interface SearchModel {
  hits: SearchHit[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
  failedKinds: string[];
  /** Kinds that hold more hits than the answer brings. */
  truncatedKinds: string[];
}

const wordsOf = (list: unknown): string[] => (Array.isArray(list) ? (list as unknown[]).filter((k): k is string => typeof k === 'string') : []);

/** Read a `search_global` success defensively: a shape this surface cannot read is a failed READ. */
export function parseSearch(body: unknown): SearchModel | null {
  const b = body as Record<string, unknown> | null;
  if (b === null || typeof b !== 'object' || !Array.isArray(b.results)) return null;
  return {
    hits: (b.results as unknown[]).map(parseHit).filter((h): h is SearchHit => h !== null),
    total: typeof b.total === 'number' ? b.total : 0,
    hasMore: b.hasMore === true,
    nextCursor: typeof b.nextCursor === 'string' ? b.nextCursor : null,
    failedKinds: wordsOf(b.failedKinds),
    truncatedKinds: wordsOf(b.truncatedKinds),
  };
}

/** A saved global search, as G00's `list_saved_views` answers it (filters carry q + entityKinds). */
export interface SavedSearch {
  viewId: string;
  name: string;
  q: string;
  entityKinds: SearchableKind[];
}

export function parseSavedSearches(body: unknown): SavedSearch[] {
  const views = (body as { savedViews?: unknown } | null)?.savedViews;
  if (!Array.isArray(views)) return [];
  const out: SavedSearch[] = [];
  for (const view of views as Record<string, unknown>[]) {
    if (view === null || typeof view !== 'object') continue;
    if (typeof view.viewId !== 'string' || typeof view.name !== 'string') continue;
    const filters = (view.filters ?? {}) as Record<string, unknown>;
    const q = typeof filters.q === 'string' ? filters.q : '';
    if (q.length === 0) continue;
    const kinds = Array.isArray(filters.entityKinds)
      ? (filters.entityKinds as unknown[]).filter(
          (k): k is SearchableKind => typeof k === 'string' && (SEARCHABLE_KIND_IDS as readonly string[]).includes(k),
        )
      : [];
    out.push({ viewId: view.viewId, name: view.name, q, entityKinds: kinds });
  }
  return out;
}
