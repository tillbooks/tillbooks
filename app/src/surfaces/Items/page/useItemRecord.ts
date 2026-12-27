/**
 * THE RECORD BEHIND THE ITEM PAGE (S23): loaded once with its neighbours, changed one field at a time and stored at once through the
 * item verbs. A change goes over the item's desk with what its writer saw (`Desk.put`): it shows at once, and what the engine refuses
 * goes back to what holds, with the reason. A new item is held on the page until it has a name, and is then stored as a draft.
 * The neighbours come once per visit; the record itself is read for the version of its desk (`lib/desk.ts`), so whatever was
 * booked anywhere on the page stands in its head too.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useT } from '../../../i18n';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { usePref } from '../../../lib/prefs';
import { deskOf, RECORD, wasLost, type End } from '../../../lib/desk';
import type { Seen, Values } from '../../../lib/typed';
import { notRead, useDeskNow, useDeskRead } from '../../../lib/useDesk';
import { refusalText } from '../../../components/states';
import type { ItemForm } from '../ItemEditor';
import { idemKey, type Account, type Category, type Item, type VatCode } from '../model';
import { useLookAgain } from '../useLookAgain';
import type { SetComponentRow } from '../SetComponents';
import type { ItemPatch } from './itemFields';
import { useItemRoom } from './parts/ItemRoom';
import { rows } from './useRead';

/** The item's own row at its desk; its warehouses are the others. */
const ITEM = 'item';
const NO_PARTS: SetComponentRow[] = [];

interface Book {
  items: Item[];
  accounts: Account[];
  vatCodes: VatCode[];
  categories: Category[];
  /** The company's currency; empty while the engine has not said it, never a guess: an amount in it then stands without one. */
  baseCurrency: string;
  form: ItemForm | null;
  /** Fields whose list of names could not be read: they say so, they do not stand empty. */
  unsure: Readonly<Record<string, 'failed'>>;
  /** Why, when asking again may help. */
  missed: Err | null;
}

/** The words of a refusal of an item verb, for the field it belongs to. */
const WORDS: Record<string, string> = {
  sku_taken: 'item.error.sku_taken',
  services_not_stockable: 'item.error.services_not_stockable',
  stock_on_hand_nonzero: 'item.error.stock_on_hand_nonzero',
  text_too_long: 'item.error.text_too_long',
};

/** What `create_item` gives a variant from its parent, or the page sends for it. Its price unit, its further units and its groups stay the parent's own. */
const TAKEN = ['unit', 'defaultTaxCode', 'categoryId', 'kind', 'defaultUnitPriceMinor', 'currency', 'costPriceMinor', 'trackStock', 'reorderPointQty', 'revenueAccountId', 'description'] as const satisfies readonly (keyof Item)[];

/** What a new item starts with: the parent's values, else the first values of the company's form. */
function fresh(book: Book, parent: Item | undefined): Item {
  const first = (field: string): string | null => book.form?.groups.flatMap((g) => g.fields).find((f) => f.key === field)?.prefill ?? null;
  const own = { id: '', name: '', sku: null, note: null, archived: false, createdAt: undefined, status: first('status') ?? 'draft', saleBlock: 'none', saleBlockReason: null };
  if (parent !== undefined) return { ...(Object.fromEntries(TAKEN.map((k) => [k, parent[k]])) as Pick<Item, (typeof TAKEN)[number]>), ...own, isSold: true, isPurchased: true, stockType: parent.trackStock === true ? 'stocked' : 'not_stocked', variantOfId: parent.id };
  return { ...own, defaultUnitPriceMinor: 0, ...(book.baseCurrency === '' ? {} : { currency: book.baseCurrency }), kind: first('kind'), unit: first('unit'), stockType: 'not_stocked', trackStock: false };
}

/** An amount means nothing without what stands beside it: whoever types one saw that too. */
const BESIDE: Readonly<Record<string, readonly string[]>> = { defaultUnitPriceMinor: ['currency', 'unit', 'unitPrice'], costPriceMinor: ['unit'] };
/** What `patch` replaces, in the words `update_item` takes back, and what it means it with. */
function beforeOf(now: Item | undefined, patch: ItemPatch): Values {
  const none: Record<string, unknown> = { status: 'active', stockType: now?.trackStock === true ? 'stocked' : 'not_stocked', isSold: true, isPurchased: true, saleBlock: 'none' };
  return Object.fromEntries([...new Set(Object.keys(patch).flatMap((k) => [k, ...(BESIDE[k] ?? [])]))].map((k) => [k, (now as unknown as Record<string, unknown> | undefined)?.[k] ?? none[k] ?? null]));
}

/** The item as somebody saw it. */
export interface Look {
  item: Item;
  after: number;
}

export interface ItemRecord {
  at: 'wait' | 'denied' | 'error' | 'missing' | 'ready';
  error: Err | null;
  reload: () => void;
  book: Book | null;
  item: Item | null;
  isNew: boolean;
  /** What it is made of; null while that is not known. */
  components: SetComponentRow[] | null;
  /** The record could not be read again: what stands may be older. */
  stale: Err | null;
  /** The item as it stands on the page now: what a value typed from here on rests on. */
  look: () => Look;
  why: (e: Err) => string;
  /** Stores one change of what was `seen`. Answers why not, or null; `made` is a new item that just got its place in the book; `back` takes the change back, as long as it still stands. */
  store: (patch: ItemPatch, seen: Look) => Promise<{ refused: Err | null; made?: Item; back?: () => Promise<string | null> }>;
  /**
   * Archives, brings back or deletes one item, and writes that into the list by its id, whichever is open by then. `then` runs as soon as it is
   * done, before the page reads again: a deleted item's page is left, not read.
   */
  act: (what: 'archive' | 'restore' | 'delete', id: string, then?: () => void) => Promise<string | null>;
}

export function useItemRecord(workspaceId: string, itemId: string, variantOfId: string | null): ItemRecord {
  const t = useT();
  const client = useClient();
  const [sort] = usePref<string>('items.list_sort');
  const { desk } = useItemRoom();
  useDeskNow(desk);
  const [book, setBook] = useState<Book | null>(null);
  const [failed, setFailed] = useState<{ at: 'denied' | 'error'; error: Err | null } | null>(null);
  const [held, setHeld] = useState<ItemPatch>({});
  const isNew = itemId === 'new';

  /** Moves with every item stored, made or read by itself: newer than a list that was on its way then. */
  const newer = useRef(0);
  const amend = useCallback((change: (items: Item[]) => Item[]) => {
    newer.current += 1;
    setBook((b) => (b === null ? b : { ...b, items: change(b.items) }));
  }, []);
  const asked = useRef(0);
  const load = useCallback(async () => {
    const turn = ++asked.current;
    const read = () =>
      Promise.all([
        client.call('list_items', { workspaceId, includeArchived: true, sort }),
        client.call('list_accounts', { workspaceId }),
        client.call('vat_codes', { workspaceId }),
        client.call('get_company_profile', { workspaceId }),
        client.call('item_categories_list', { workspaceId }),
        client.call('forms_get', { workspaceId, entityKind: 'item' }),
      ]);
    let since = newer.current;
    let answers = await read();
    while (turn === asked.current && since !== newer.current) {
      since = newer.current;
      answers = await read();
    }
    const [items, accounts, vat, profile, categories, form] = answers;
    if (turn !== asked.current) return;
    if (isErr(items.body)) {
      setFailed({ at: items.body.error === 'permission_denied' || items.status === 403 ? 'denied' : 'error', error: items.body });
      return;
    }
    const base = isErr(profile.body) ? null : (profile.body.profile as { baseCurrency?: string | null } | undefined)?.baseCurrency;
    setFailed(null);
    const lists = [
      { body: accounts.body, of: ['sales.revenue_account'] },
      { body: vat.body, of: ['sales.vat_code'] },
      { body: categories.body, of: ['base.category'] },
    ].filter(({ body }) => isErr(body));
    setBook({
      unsure: Object.fromEntries(lists.flatMap(({ of }) => of.map((id) => [id, 'failed' as const]))),
      missed: lists.map(({ body }) => body as Err).find(notRead) ?? null,
      items: rows<Item>(items.body.items),
      accounts: isErr(accounts.body) ? [] : rows<Account>(accounts.body.accounts),
      vatCodes: isErr(vat.body) ? [] : rows<VatCode>(vat.body.taxCodes),
      categories: isErr(categories.body) ? [] : rows<Category>(categories.body.categories),
      baseCurrency: base ?? '',
      form: isErr(form.body) ? null : ((form.body as unknown as { form?: ItemForm }).form ?? null),
    });
  }, [client, workspaceId, sort]);
  useEffect(() => {
    void load();
  }, [load]);

  // Another new item starts empty.
  useEffect(() => setHeld({}), [itemId, variantOfId]);

  const base = useMemo<Item | null>(() => {
    if (book === null) return null;
    if (!isNew) return book.items.find((i) => i.id === itemId) ?? null;
    return { ...fresh(book, book.items.find((i) => i.id === variantOfId)), ...held } as Item;
  }, [book, itemId, isNew, variantOfId, held]);
  // What is on its way stands on the page already.
  const onWay = base === null || isNew ? base : desk.typed.over(ITEM, base);
  const item = onWay === null || onWay === base ? base : { ...onWay, trackStock: onWay.stockType === undefined ? onWay.trackStock : onWay.stockType === 'stocked' };
  const own = useDeskRead<{ item: Item; components: SetComponentRow[] }>(desk, book === null || isNew ? null : JSON.stringify(['get_item', itemId]), async () => {
    const { body } = await client.call('get_item', { workspaceId, itemId });
    return isErr(body) ? body : { item: (body as unknown as { item: Item }).item, components: rows((body as Record<string, unknown>).components) };
  }, true, (part) => part === ITEM);
  useEffect(() => {
    const now = own.value?.item;
    if (now === undefined) return;
    // The engine leaves an empty price unit out of its answer.
    amend((items) => items.map((i) => (i.id === now.id ? { ...i, unitPrice: undefined, ...now } : i)));
  }, [own.value, amend]);
  const gone = own.error?.error === 'not_found';
  // Deleted, perhaps without an answer: no other item offers it as its neighbour.
  useEffect(() => {
    if (gone) amend((items) => items.filter((i) => i.id !== itemId));
  }, [gone, itemId, amend]);
  const looking = useLookAgain(itemId, book === null || isNew ? null : item !== null, load);
  const latest = useRef({ item, book, held, itemId });
  latest.current = { item, book, held, itemId };

  const keep = useCallback((id: string, change: (was: Item) => Item) => amend((items) => items.map((i) => (i.id === id ? change(i) : i))), [amend]);
  const why = useCallback((error: Err) => refusalText(t, error, { keys: WORDS }), [t]);
  /** A write goes over the desk of its item, whichever page is open by then. */
  const at = useCallback((id: string) => deskOf(client, { book: workspaceId, kind: 'item', id }), [client, workspaceId]);

  /** One stored item changed. */
  const change = useCallback(
    async (id: string, patch: ItemPatch, seen: Seen): Promise<{ refused: Err | null; back?: () => Promise<string | null> }> => {
      const its = at(id);
      const put = (values: Values, saw: Seen) =>
        its.put({
          name: '',
          why,
          values,
          seen: saw,
          store: async ({ send, expected }) => {
            const res = await send('update_item', { itemId: id, patch: { ...values }, expected });
            if (isErr(res as Err)) return res as Err;
            const stored = (res as { item?: Item }).item;
            if (stored !== undefined) keep(id, (was) => ({ ...was, unitPrice: undefined, ...stored }));
            return null;
          },
        });
      const { refused, stood } = await put(patch as Values, seen);
      if (refused !== null) return { refused };
      const now = its.typed.seen(ITEM, { ...stood, ...patch });
      const before = Object.fromEntries(Object.keys(patch).map((k) => [k, stood[k] ?? null]));
      return {
        refused: null,
        back: async () => {
          const end = await put(before, now);
          return end.refused === null ? null : why(end.refused);
        },
      };
    },
    [at, keep, why],
  );

  /** `making` holds back what is typed while a new item is on its way. */
  const making = useRef<Promise<string | null> | null>(null);
  const visit = useRef({});
  useEffect(() => {
    visit.current = {};
    making.current = null;
  }, [itemId, variantOfId]);

  const store = useCallback<ItemRecord['store']>(
    async (patch, { item: saw, after }) => {
      const now = latest.current.item;
      if (now === null) return { refused: null };
      const seen: Seen = { ...at(now.id).typed.seen(ITEM, beforeOf(saw, patch)), after };
      if (now.id !== '') return change(now.id, patch, seen);
      // One at a time: whoever waited looks again whether the next one already tries.
      while (making.current !== null) {
        const made = await making.current;
        // Typed on a page that had no item yet: there was nothing of anybody else's to see.
        if (made !== null) return change(made, patch, at(made).typed.seen(ITEM, {}));
      }

      const all: ItemPatch = { ...latest.current.held, ...patch };
      latest.current.held = all;
      setHeld(all);
      const name = all.name;
      if (name === undefined) return { refused: null };
      const start = latest.current.item ?? now;
      const given = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null));
      const input = {
        defaultUnitPriceMinor: start.defaultUnitPriceMinor,
        status: start.status,
        ...(start.currency === null || start.currency === undefined ? {} : { currency: start.currency }),
        // A variant takes its parent's values in the engine; another item takes the form's first ones from here.
        ...(variantOfId === null ? { ...(start.kind === null || start.kind === undefined ? {} : { kind: start.kind }), ...(start.unit === null || start.unit === undefined ? {} : { unit: start.unit }) } : { variantOfId }),
        ...given,
        name,
        idempotencyKey: idemKey('item'),
      };
      let has: (id: string | null) => void = () => undefined;
      const mine = new Promise<string | null>((r) => (has = r));
      making.current = mine;
      const failed = (error: Err): End => {
        // What was typed stays, but for the name: with it the next try starts.
        const { name: _, ...back } = latest.current.held;
        latest.current.held = back;
        setHeld(back);
        making.current = null;
        has(null);
        return { refused: error };
      };
      let item: Item | null = null;
      // One whose answer was lost waits at the desk, as it was asked: the next try asks the same first, so no second one is made.
      // Whoever went away and types another name means another item.
      const { open } = at('new');
      const slot = `create ${variantOfId ?? ''}`;
      const left = open.get(slot) as { visit: object; asked: Record<string, unknown> } | undefined;
      let sent = left !== undefined && (left.visit === visit.current || left.asked.name === name) ? left.asked : null;
      const mind = (asked: Record<string, unknown> | null) => {
        sent = asked;
        if (asked === null) open.delete(slot);
        else open.set(slot, { visit: visit.current, asked });
      };
      const end = await at('new').beside({
        name: '',
        why,
        act: async ({ send }) => {
          let res: unknown = null;
          for (const asked of sent === null ? [input] : [sent, input]) {
            mind(asked);
            res = await send('create_item', asked);
            if (!isErr(res as Err)) break;
            // Nothing here can say whether it was made.
            if (wasLost(res as Err)) return failed({ ok: false, error: 'unsure' });
            if ((res as Err).retryable === true) return failed(res as Err);
            // Refused by the engine, so nothing was made: what stands on the page now is another try.
            mind(null);
          }
          if (isErr(res as Err)) return failed(res as Err);
          item = (res as { item: Item }).item;
          open.delete(slot);
          has(item.id);
          return { done: null };
        },
      });
      if ('refused' in end) {
        // It broke on the way and freed nobody.
        if (making.current === mine) failed(end.refused);
        return { refused: end.refused };
      }
      const made_ = item as unknown as Item;
      amend((items) => [...items.filter((i) => i.id !== made_.id), made_]);
      // It was the one asked for before: what was typed since is stored on it.
      const was = sent ?? {};
      const since = Object.fromEntries(Object.entries(all).filter(([k, v]) => JSON.stringify(v ?? null) !== JSON.stringify(was[k] ?? null))) as ItemPatch;
      if (Object.keys(since).length > 0) {
        const { refused } = await change(made_.id, since, at(made_.id).typed.seen(ITEM, beforeOf(made_, since)));
        if (refused !== null) at(made_.id).tell({ text: `${made_.name}: ${why(refused)}`, bad: true });
      }
      return { refused: null, made: made_ };
    },
    [amend, at, variantOfId, change, why],
  );

  const act = useCallback<ItemRecord['act']>(
    async (what, id, then) => {
      const end = await at(id).beside({
        name: '',
        why,
        order: RECORD,
        act: async ({ write }) => {
          const res = await (what === 'delete' ? write('delete_item', { itemId: id, idempotencyKey: `del-${id}` }) : what === 'archive' ? write('archive_item', { itemId: id }) : write('unarchive_item', { itemId: id }));
          if (isErr(res as Err)) return { refused: res as Err };
          if (what !== 'delete') keep(id, (was) => ({ ...was, archived: what === 'archive' }));
          // The open page of a deleted item is left by whoever asked; until then it stands as it is.
          else if (latest.current.itemId !== id) amend((items) => items.filter((i) => i.id !== id));
          then?.();
          return { done: null };
        },
      });
      return 'refused' in end ? why(end.refused) : null;
    },
    [amend, at, keep, why],
  );

  return {
    at: failed !== null ? failed.at : own.error?.error === 'permission_denied' ? 'denied' : gone ? 'missing' : book === null || looking ? 'wait' : item === null || (isNew && variantOfId !== null && !book.items.some((i) => i.id === variantOfId)) ? 'missing' : 'ready',
    error: failed?.error ?? null,
    reload: () => void load(),
    book,
    item,
    isNew,
    components: isNew ? NO_PARTS : (own.value?.components ?? null),
    stale: own.error,
    look: () => ({ item: item ?? ({} as Item), after: desk.typed.seen(ITEM, {}).after }),
    why,
    store,
    act,
  };
}
