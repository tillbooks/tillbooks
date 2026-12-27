import { bookToday } from '../../../../lib/bookDay';
import type { Err } from '../../../../lib/client';
import { useOptionalWorkspaceId } from '../../../../app/workspace';
import { useDeskRead } from '../../../../lib/useDesk';
import { useSettingsEpoch } from '../../../../lib/useSetting';
import { useItemRoom } from '../parts/ItemRoom';
import { refused, useCall, type Call } from '../parts/useCall';
import type { Rule } from './model';

export interface PreiseData {
  rules: Rule[];
  names: Map<string, string>;
  /** This person may not see the customers: then nobody of them has a name here. */
  noNames: boolean;
  today: string;
}

const PAGE = 1000;

async function readRules(call: Call, itemId: string): Promise<Rule[] | Err> {
  const all: Rule[] = [];
  for (;;) {
    const page = await call('price_rules_list', { itemId, limit: PAGE, offset: all.length });
    if (refused(page)) return page;
    const rows = (page.rules ?? []) as Rule[];
    all.push(...rows);
    if (page.nextOffset === null || page.nextOffset === undefined || rows.length === 0) return all;
  }
}
async function readPreise(call: Call, itemId: string): Promise<PreiseData | Err> {
  const today = bookToday();
  const [rules, contacts] = await Promise.all([readRules(call, itemId), call('list_contacts', { includeArchived: true })]);
  if (!Array.isArray(rules)) return rules;
  // Who may not see the customers still sees what «Alle» pay.
  const noContacts = refused(contacts) && contacts.error === 'permission_denied';
  if (refused(contacts) && !noContacts) return contacts;
  const people = noContacts ? [] : ((contacts as { contacts?: { id: string; name: string }[] }).contacts ?? []);
  return {
    rules,
    names: new Map(people.map((c) => [c.id, c.name])),
    noNames: noContacts,
    today,
  };
}

/** A price rests on the company's settings too (units, how a set is priced): another setting is another question. */
const useEpoch = (): number => useSettingsEpoch('settings', useOptionalWorkspaceId() ?? '');

/** The item's prices as rules (its own price is one of them) and the names of the customers. */
export function usePreise(itemId: string): { data: PreiseData | null; loading: boolean; error: Err | null; reload: () => void } {
  const call = useCall();
  const { desk } = useItemRoom();
  const { value, reading, error, again } = useDeskRead<PreiseData>(desk, JSON.stringify(['preise', itemId, bookToday(), useEpoch()]), () => readPreise(call, itemId));
  return { data: value, loading: reading, error, reload: again };
}

export interface Cell {
  priceMinor?: number;
  currency?: string;
  error?: string;
}
const SHEET_MAX = 1000;
/** The prices of many columns for this one item, in as few questions as the engine allows. A row stands for its column: other columns are another question. */
export function useSheet(itemId: string, columns: readonly Record<string, string>[]): { cells: Cell[] | null; reading: boolean; error: Err | null; again: () => void } {
  const call = useCall();
  const { desk } = useItemRoom();
  const { value, reading, error, again } = useDeskRead<Cell[]>(desk, JSON.stringify(['sheet', itemId, columns, useEpoch()]), async () => {
    const cells: Cell[] = [];
    for (let i = 0; i < columns.length; i += SHEET_MAX) {
      const body = await call('price_sheet', { items: [itemId], columns: columns.slice(i, i + SHEET_MAX) });
      if (refused(body)) return body;
      cells.push(...((body.rows as { cells?: Cell[] }[] | undefined)?.[0]?.cells ?? []));
    }
    return cells;
  });
  return { cells: value, reading, error, again };
}
