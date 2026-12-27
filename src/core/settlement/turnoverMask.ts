/**
 * WHAT AN AGENT MAY NOT READ OFF A TURNOVER BOARD (the owner's point 6 on the Umsatz review, `entryText.ts`). A person
 * may filter a chart to one customer and may write that customer into its title, so a board names payers as well as a
 * booking does. A reader who may not see who paid gets the chart without them:
 *  - a title a person wrote is left out, whole: nothing in it says which word is a name. A title written by a seat that
 *    could not see a payer (`titleSafe`) stays, for a reader who may see the contacts it may still name;
 *  - a payer in the customer filter becomes `payer:masked`; the figures stay the person's, only the name is gone;
 *  - `hidden` says which of the two were left out, so an answer never looks as if there was nothing.
 *
 * A leaf module: `prefs_get` and `prefs_list` read the stored board through it too, so no second door shows more.
 */

import { randomUUID } from 'node:crypto';

/** The customer key of every payer, for a reader who may not see which one. */
export const MASKED_PAYER = 'payer:masked';
export const MASKED_CONTACT = 'contact:masked';

/**
 * What a reader may see: who paid (`seesPayers`), the contacts (`read_master_data`), and the titles a person wrote.
 * `alias` names one hidden customer of a filter without saying who it is (`contact:masked:<token>`), so a person can send
 * the filter back with every key meaning what it meant. An agent has none: it does not change such a filter.
 */
export type BoardReader = { payers: boolean; contacts: boolean; titles: boolean; alias?: (key: string) => string };

/** A key as it is compared: `PAYER:Aro` is read as `payer:aro` further on (`keyToday`), so it is hidden as that. */
const plain = (key: string): string => key.trim().toLowerCase();
const merged = (key: string): string => (plain(key).startsWith('payer:') ? MASKED_PAYER : MASKED_CONTACT);
export const isAlias = (key: string): boolean => plain(key).startsWith(`${MASKED_PAYER}:`) || plain(key).startsWith(`${MASKED_CONTACT}:`);

/**
 * The aliases of the customers hidden from a person, per book and person: what `contact:masked:<token>` on their board
 * stands for. In memory only, so a token says nothing and opens nothing for anyone else; after a restart an old one is
 * refused, never read as another customer or as all of them.
 */
type Seat = { store: object; workspaceId: string; actor: string };
type Aliases = { of: Map<string, string>; key: Map<string, string> };
const ALIASES = new WeakMap<object, Map<string, Aliases>>();
function aliasesOf(ctx: Seat): Aliases {
  const seats = ALIASES.get(ctx.store) ?? new Map<string, Aliases>();
  ALIASES.set(ctx.store, seats);
  const seat = JSON.stringify([ctx.workspaceId, ctx.actor]);
  const own = seats.get(seat) ?? { of: new Map<string, string>(), key: new Map<string, string>() };
  seats.set(seat, own);
  return own;
}
export function aliasOf(ctx: Seat, key: string): string {
  const { of, key: back } = aliasesOf(ctx);
  const known = of.get(key);
  if (known !== undefined) return known;
  const alias = `${merged(key)}:${randomUUID()}`;
  of.set(key, alias);
  back.set(alias, key);
  return alias;
}

export function hiddenCustomer(key: string, reader: BoardReader): boolean {
  const k = plain(key);
  if (k.startsWith('payer:')) return !reader.payers && k !== MASKED_PAYER;
  if (k.startsWith('contact:')) return !reader.contacts && k !== MASKED_CONTACT;
  return false;
}

/** One stored chart as `reader` may see it. The input is stored JSON: anything that is no chart passes unchanged. */
export function maskChart<T>(chart: T, reader: BoardReader): T & { hidden?: ('title' | 'customer')[] } {
  if ((reader.payers && reader.contacts && reader.titles) || typeof chart !== 'object' || chart === null || Array.isArray(chart)) return chart as T & { hidden?: ('title' | 'customer')[] };
  const out: Record<string, unknown> = { ...(chart as Record<string, unknown>) };
  const hidden: ('title' | 'customer')[] = [];
  if (!reader.titles && typeof out.title === 'string' && !(out.titleSafe === true && reader.contacts)) {
    delete out.title;
    hidden.push('title');
  }
  const only = out.only as { customer?: unknown } | undefined;
  if (typeof only === 'object' && only !== null && Array.isArray(only.customer)) {
    const keys = only.customer as unknown[];
    if (keys.some((k) => typeof k === 'string' && hiddenCustomer(k, reader))) {
      const seen = keys.map((k) => (typeof k === 'string' ? shownKey(k, reader) : k));
      out.only = { ...only, customer: [...new Set(seen)] };
      hidden.push('customer');
    }
  }
  if (hidden.length > 0) out.hidden = hidden;
  return out as T & { hidden?: ('title' | 'customer')[] };
}

const shownKey = (key: string, reader: BoardReader): string => (hiddenCustomer(key, reader) ? (reader.alias?.(key) ?? merged(key)) : key);

/** Filter keys as this reader may see them: one alias per hidden customer, else one key for all payers and one for all contacts. */
export const shownKeys = (keys: readonly string[], reader: BoardReader): string[] => [...new Set(keys.map((k) => shownKey(k, reader)))];

/**
 * A chart's filter as it may be stored: an alias of this reader's own becomes the customer again, key by key. Undefined
 * when it names any other customer the reader cannot see, or a guess would tell who paid.
 */
export function unmasked(seat: Seat, chart: Record<string, unknown>, reader: BoardReader): Record<string, unknown> | undefined {
  const only = chart.only as { customer?: unknown } | null | undefined;
  const keys = only?.customer;
  if (!Array.isArray(keys)) return chart;
  const back = reader.alias === undefined ? undefined : aliasesOf(seat).key;
  const customer: unknown[] = [];
  for (const k of keys as unknown[]) {
    const own = typeof k === 'string' ? back?.get(k) : undefined;
    if (own === undefined && typeof k === 'string' && (isAlias(k) || hiddenCustomer(k, reader))) return undefined;
    customer.push(own ?? k);
  }
  return { ...chart, only: { ...only, customer } };
}
