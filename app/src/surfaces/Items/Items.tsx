/**
 * Items, the products/items master surface (D00 §6, extending A09's Stammdaten items half).
 *
 * THE PAGE IS THE LIST (the owner's pick of 23.12.2026, `docs/planning/design/item-list-tabs.md`): the views of the list are tabs
 * over it (`tables.view_names`), the search stands in the head, ticked rows bring their acts in its place, and what is not the
 * list (filters no head carries, categories, price lists, import) is behind the three dots. `items.categories_place = side` puts
 * the categories beside the list. On a phone a row is two lines.
 * Prices render through the P11 formatMoney helper; a row carries integer Rappen, never a float (P2).
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-23)
 *
 * This is the first surface to adopt the D118 B2 primitive foundation, so most of what used to be
 * hand-rolled here (and its per-surface CSS) is gone in favour of the shared components:
 *
 *   - the catalog list is the shared `DataTable` (frame overflow, sticky header, density and the
 *     five states in one place), instead of a bespoke `<ul>` of flex rows;
 *   - the create/edit overlay is the shared `DetailDrawer` (see `ItemEditor.tsx`);
 *   - the page header is the shared `SurfaceHeader`, the search the shared `HeadSearch`.
 *
 * The price lists are a part of the page with an address (`?part=pricelists`): PriceLists reads nothing until it is opened.
 *
 * Archive is a soft flag; delete is the hard-delete fenced by the engine's reference census.
 *
 * ## THE ARTIKELSEITE (D228 point 8, Artikel U1, 23.11.2026)
 *
 * The owner picked option B: a row opens the item as its OWN PAGE (`/items/:id`, `ItemPage.tsx`), the list is a
 * page of its own with the gear (`ItemsGear`: columns, sort, variants, margin, period, how an item opens), the
 * filter chips (status, the defaults that are missing), a bulk bar over the selection (the acts the engine has:
 * archive and delete; the money acts of slice S5 are not here), the read-only mark and the empty state. The person
 * setting `items.record_open` keeps the other two ways: `sheet` is the drawer this surface had, and `row` falls back
 * to the page until "U-later record_open alternatives" builds it (TODO, recorded in docs/ux/artikel-frame.md).
 *
 * ## ROUND 2 (D137)
 *
 * The row opens the editor (K-21) and every other verb (Variante, Archivieren, Löschen) sits behind
 * the one trailing overflow. The tax column shows the short rate ("8.1%") with the code's full name
 * in a real tooltip (K-19): the three-line pill used to drive the row to 80px and push the table past
 * its frame. The category list is a list of rows, the current one marked with `aria-current` and the
 * pill (K-11, K-22), and an archived item says so as a `Status` word in dim ink (K-22, K-36).
 *
 * ## THE HARD DELETE ASKS FIRST, AND A REFUSAL SAYS WHAT AND OFFERS THE ALTERNATIVE (2026-07-30)
 *
 * `delete_item` used to fire straight off the overflow menu: the Studio's ONLY one-click irreversible
 * destructive action, on a surface where every neighbour (`Accounts`, `DocumentEditor`) already gated
 * its own behind a `ConfirmDialog`. It is gated now, and the menu item carries `danger` like every
 * other destructive item in the app.
 *
 * The refusal path mattered more. The engine returns `refs` precisely so the surface can NAME what
 * still points at the item, and `deleteItem`'s docblock says the caller offers archive instead;
 * neither reached the screen. Worse, `errors.item_referenced` had no message at all, and `ErrorBanner`
 * treats an unmapped code as `reportable` (D48), so a correct, deliberate refusal by a working fence
 * invited the operator to file a bug report about it. Now the banner names the reference kinds and the
 * archive alternative sits beside it.
 *
 * ## THE CATEGORY TREE IS BUILT HERE, NOT ONLY RENDERED (2026-07-30)
 *
 * `item_categories_upsert` was only ever called as `{ workspaceId, name }`, so the Studio could create
 * ROOT categories and nothing else: no child, no rename, no re-file. `item_categories_delete` had zero
 * callers in the whole app. A verb that is built, registered and tested but that no surface can reach
 * is missing functionality rather than missing polish, so the sidebar now carries the whole two-level
 * tree: a child under a root, a rename, and a delete behind a confirm whose refusal (`category_in_use`)
 * explains itself.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import {
  EmptyState,
  ErrorBanner,
  NoWorkspaceState,
  PermissionDenied,
} from '../../components/states';
import { DetailDrawer } from '../../components/DetailDrawer';
import { DockedPanel, usePanel, Workspace } from '../../components/workspace/DockedPanel';
import { HeaderFilterButton, SignLegend } from '../../components/HeaderFilter/HeaderFilter';
import { ListRows, TableGear, MeasuredList, usePhoneRows, useTableList, useTablePick, useViewNames, type TableColumn, type TableList } from '../../components/TableList';
import type { HeaderSort } from '../../components/HeaderFilter/useHeaderFilter';
import { SignedAmount } from '../../components/SignedAmount';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FacetChip } from '../../components/FilterBar';
import { HeadSearch } from '../../components/HeadSearch';
import { Modal } from '../../components/Modal';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';
import { Tooltip } from '../../components/Tooltip';
import { SurfaceHelp, useHeadHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { ChevronDownGlyph, ChevronRightGlyph, ListGlyph, TagGlyph } from '../../components/icons';
import { menuGlyph } from '../../components/icons/menuGlyph';
import { useCan, CAP } from '../../lib/capabilities';
import { useCut } from '../../lib/useCut';
import { PHONE, useMedia } from '../../lib/useMedia';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import type { Err } from '../../lib/client';
import { ItemEditor, type ItemForm } from './ItemEditor';
import { useHiddenGroups } from './FormHide';
import { spareItemColumns } from './spareColumns';
import { ItemsGear, ITEM_LIST_COLUMNS, ITEM_LIST_COLUMNS_BEFORE } from './ItemsGear';
import { bpPct } from './ItemPage';
import { usePref } from '../../lib/prefs';
import { itemHref } from '../../lib/addresses';
import { PriceLists } from './PriceLists';
import { BulkSetDialog } from './BulkSetDialog';
import { ImportDialog } from './ImportDialog';
import {
  ITEM_UNITS,
  categoryTree,
  idemKey,
  matchesSearch,
  tellListed,
  type Account,
  type Category,
  type Item,
  type VatCode,
} from './model';

type DrawerState =
  | { mode: 'create' }
  | { mode: 'variant'; parent: Item }
  | { mode: 'edit'; item: Item }
  | null;

/**
 * A pending destructive act, held until the operator confirms it.
 *
 * One state for both kinds rather than two booleans: only one confirm can be open at a time, and a
 * shape that cannot represent two open dialogs is the cheapest way to keep it that way.
 */
type Pending = { kind: 'item'; item: Item } | { kind: 'category'; category: Category } | null;

/**
 * A pending category name entry, held until the operator confirms it in the in-app dialog.
 *
 * Category create and rename used the native `window.prompt`, the only two calls of it left on this
 * surface: unstyled, non-theme-aware browser chrome with no inline validation, and silently inert in
 * webviews that suppress `window.prompt`. This state drives the themed `CategoryDialog` instead, so
 * naming a category stays inside the app with real validation, exactly like every other create flow
 * here.
 */
type CategoryPrompt =
  | { mode: 'create'; parent?: Category }
  | { mode: 'rename'; category: Category }
  | null;

/**
 * A row-level rejection, together with the item it was about.
 *
 * The item travels with the error because `item_referenced` has an ALTERNATIVE (archive this same
 * item), and an error object alone cannot say which row to offer it for.
 */
type RowError = { err: Err; item?: Item } | null;

type Tab = 'items' | 'pricelists';

/** One catalog row: an item and whether it renders indented as a variant under its parent. */
type Row = { item: Item; parent: Item; isVariant: boolean };

const rowId = ({ item }: Row): string => item.id;
/** The order the engine lists in, for the quiet arrow in the head. */
const LIST_SORTS: Record<string, HeaderSort> = { name: { key: 'name', dir: 'asc' }, sku: { key: 'sku', dir: 'asc' }, price: { key: 'price', dir: 'asc' }, price_desc: { key: 'price', dir: 'desc' } };
const COLUMN_CHOICE = { pref: 'items.list_columns', of: ITEM_LIST_COLUMNS, before: ITEM_LIST_COLUMNS_BEFORE };
const ITEM_VIEWS = { kind: 'item' };
const ITEM_FIELDS = { entityKind: 'item', idOf: rowId };

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * A tax code's short form for the catalog cell (K-19): its rate ("8.1%", "0%"), read off the engine's
 * integer basis points, else the first rate written in its label, else the code itself. The full name
 * stays one hover or focus away, in the tooltip.
 */
export function shortTaxCode(vat: VatCode | undefined, code: string): string {
  if (vat !== undefined && typeof vat.rateBp === 'number' && Number.isFinite(vat.rateBp)) {
    return `${vat.rateBp / 100}%`;
  }
  const written = vat?.label.match(/\d+(?:[.,]\d+)?\s?%/);
  return written !== undefined && written !== null ? written[0].replace(/\s/, '') : code;
}

export function Items() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  /**
   * THE PADLOCK (A24, F5 retrofit). Every write on this surface, the D00 categories and price lists
   * included, is `manage_master_data`, so every write affordance is ABSENT for an actor the engine
   * would refuse (the Contacts idiom). `useCan` fails open while `whoami` is unresolved: the
   * engine's `ctxAction` gate is the one that decides.
   */
  const canManage = useCan(CAP.manageMasterData);
  // D00 G1 (row preis-approve): accepting a waiting price needs approve_price as well (the engine's ALL-OF).
  const canApprovePrice = useCan(CAP.approvePrice);
  // The engine gives cost and margin to who may read the books (ITEM_COSTS_CAPABILITY).
  const costsHidden = !useCan(CAP.readBooks);
  const navigate = useNavigate();
  const [recordOpen] = usePref<string>('items.record_open');
  const [listSort] = usePref<string>('items.list_sort');
  const [variantsView] = usePref<string>('items.variants_view');
  const [listView] = usePref<string>('items.list_view');
  const [statsPeriod] = usePref<string>('items.stats_period');

  const [categoriesPlace] = usePref<string>('items.categories_place');
  const categoriesBeside = categoriesPlace === 'side';
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('part') === 'pricelists' ? 'pricelists' : 'items';
  const setTab = (to: Tab) => setParams(to === 'pricelists' ? { part: 'pricelists' } : {});
  const phone = useMedia(PHONE);
  const headHelp = useHeadHelp('Items');
  const phoneRows = usePhoneRows();

  const [items, setItems] = useState<Item[]>([]);
  /** The items the engine names for a filter of «Mehr» (status, what is missing); null: none is set. */
  const [named, setNamed] = useState<ReadonlySet<string> | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [vatCodes, setVatCodes] = useState<VatCode[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  /** What the company's form shows of an item; null: not read. */
  const [form, setForm] = useState<ItemForm | null>(null);
  const { mine } = useHiddenGroups();
  const [baseCurrency, setBaseCurrency] = useState(''); // empty until the engine has said it, never a guess

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);

  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [missingFilter, setMissingFilter] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const [bulkDelete, setBulkDelete] = useState(false);
  // D00 S5a: the bulk set dialog, the last recorded act (its way back), and a partial revert waiting for a yes.
  const [bulkSet, setBulkSet] = useState(false);
  const [importing, setImporting] = useState(false);
  const [lastAct, setLastAct] = useState<{ id: string; n: number } | null>(null);
  const [partialRevert, setPartialRevert] = useState<{ digest: string; refused: number } | null>(null);
  const [figures, setFigures] = useState<Map<string, { quantityMilli: number; netMinor: number | null; currency: string | null; marginBp: number | null }>>(new Map());
  const [onHand, setOnHand] = useState<Map<string, number>>(new Map());
  // A24: without read_sales the figure columns stay away and one icon says why on hover.
  const [figuresDenied, setFiguresDenied] = useState(false);
  // US-D00.27: the summary says when this person may not see what a sale earned; then there is no such column at all.
  const [marginHidden, setMarginHidden] = useState(false);
  /** Which of the page's extra reads are in: a view that filters by another is not counted. */
  const [read, setRead] = useState({ figures: false, stock: false });
  /** The stock was asked for and did not come; the turn asks once more. */
  const [stockRefused, setStockRefused] = useState(false);
  const [stockTurn, setStockTurn] = useState(0);

  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [rowError, setRowError] = useState<RowError>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [categoryPrompt, setCategoryPrompt] = useState<CategoryPrompt>(null);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  /** The phone shows its ticks. */
  const [picking, setPicking] = useState(false);
  const [signs, setSigns] = useState(false);
  const categoriesId = useId();
  // The categories opened from the three dots: docked beside the list, which a click filters; a sheet on the phone (S8).
  const panel = usePanel();
  const docked = panel.id === 'categories' && !categoriesBeside && !phone;
  const fold = useRef<HTMLButtonElement | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setDenied(false);

    const asks = { workspaceId, includeArchived: showArchived, sort: listSort, ...(listView !== '' ? { savedViewId: listView } : {}) };
    const facet = { ...(statusFilter !== null ? { status: statusFilter } : {}), ...(missingFilter !== null ? { missing: missingFilter } : {}) };
    const [itemsResp, namedResp, accountsResp, vatResp, profileResp, categoriesResp, formResp] = await Promise.all([
      client.call('list_items', asks),
      // Which of them a filter of «Mehr» names, the engine says; the page keeps them all, so it can say «12 von 200».
      Object.keys(facet).length === 0 ? null : client.call('list_items', { ...asks, ...facet }),
      client.call('list_accounts', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
      client.call('get_company_profile', { workspaceId }),
      client.call('item_categories_list', { workspaceId }),
      client.call('forms_get', { workspaceId, entityKind: 'item' }),
    ]);

    if (isErr(itemsResp.body)) {
      if (itemsResp.body.error === 'permission_denied' || itemsResp.status === 403) setDenied(true);
      else setError(itemsResp.body);
      setLoading(false);
      return;
    }

    if (namedResp !== null && isErr(namedResp.body)) {
      setError(namedResp.body);
      setLoading(false);
      return;
    }

    setItems(asArray<Item>(itemsResp.body.items));
    setNamed(namedResp === null ? null : new Set(asArray<Item>((namedResp.body as { items?: unknown }).items).map((item) => item.id)));
    setAccounts(isErr(accountsResp.body) ? [] : asArray<Account>(accountsResp.body.accounts));
    setVatCodes(isErr(vatResp.body) ? [] : asArray<VatCode>(vatResp.body.taxCodes));
    // Categories are additive: a workspace with none, or an engine that has not shipped the read yet,
    // simply shows "Alle Artikel" and no sidebar entries.
    setCategories(isErr(categoriesResp.body) ? [] : asArray<Category>(categoriesResp.body.categories));
    setForm(isErr(formResp.body) ? null : ((formResp.body as unknown as { form?: ItemForm }).form ?? null));
    if (!isErr(profileResp.body)) {
      const profile = profileResp.body.profile as { baseCurrency?: string | null } | undefined;
      const base = profile?.baseCurrency ?? null;
      if (base !== null && base !== '') setBaseCurrency(base);
    }
    setLoading(false);
  }, [client, workspaceId, showArchived, listSort, statusFilter, missingFilter, listView]);

  useEffect(() => {
    void load();
  }, [load]);

  /** D228 point 8: how a row opens (`items.record_open`). `row` falls back to the page (U-later). */
  const openItem = (item: Item) => {
    if (recordOpen === 'sheet') setDrawer({ mode: 'edit', item });
    else navigate(itemHref(item.id));
  };
  const openCreate = () => {
    if (recordOpen === 'sheet') setDrawer({ mode: 'create' });
    else navigate('/items/new');
  };
  const openVariant = (parent: Item) => {
    if (recordOpen === 'sheet') setDrawer({ mode: 'variant', parent });
    else navigate(`/items/new?variantOf=${parent.id}`);
  };

  const categoryName = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of categories) map.set(c.id, c.name);
    return map;
  }, [categories]);

  // Variants indented under their parent: parents (and un-varianted items) first, each followed by its variants. A sort or a
  // filter of the heads looks at every item: then each variant is a line of its own.
  const [arranged, setArranged] = useState(false);
  const listed = useMemo(() => (named === null ? items : items.filter((item) => named.has(item.id))), [items, named]);
  const rows = useMemo<Row[]>(() => {
    // The engine's order (`items.list_sort`, sent as `list_items.sort`); variants follow their parent.
    // `name` (the default) is also kept by name here, the A09 order, so an answer in another order still reads A to Z.
    const byName = (a: Item, b: Item) => (listSort === 'name' ? a.name.localeCompare(b.name) : 0);
    const out: Row[] = [];
    const ids = new Set(listed.map((item) => item.id));
    // A variant whose parent is not in the list (archived, or not what the page's filter asks) is a line of its own: it can be
    // sold, so it is never counted without being shown.
    const alone = (item: Item) => item.variantOfId === undefined || item.variantOfId === null || !ids.has(item.variantOfId);
    for (const parent of listed.filter(alone).sort(byName)) {
      out.push({ item: parent, parent, isVariant: false });
      // US-D00.17: folded behind a count unless the person opens them (`items.variants_view`) or this one.
      if (variantsView === 'folded' && !unfolded.has(parent.id) && !arranged) continue;
      for (const variant of listed.filter((i) => i.variantOfId === parent.id).sort(byName)) out.push({ item: variant, parent, isVariant: true });
    }
    return out;
  }, [listed, variantsView, unfolded, listSort, arranged]);
  // The search and the category apply to the parents; a variant follows its parent. `t`: the search reads the unit's word.
  const keep = useCallback(
    ({ parent }: Row): boolean => matchesSearch(parent, search, unitLabel) && (categoryFilter === null || parent.categoryId === categoryFilter),
    [search, categoryFilter, t],
  );
  const variantCount = useMemo(() => {
    const map = new Map<string, number>();
    for (const i of listed) if (i.variantOfId !== undefined && i.variantOfId !== null) map.set(i.variantOfId, (map.get(i.variantOfId) ?? 0) + 1);
    return map;
  }, [listed]);

  const vatByCode = useMemo(() => {
    const map = new Map<string, VatCode>();
    for (const code of vatCodes) map.set(code.code, code);
    return map;
  }, [vatCodes]);

  // A book that keeps no stock asks for none: the column is empty at once and folds.
  const keepsStock = items.some((item) => item.trackStock === true);
  // US-D00.22: the person's columns (`items.list_columns`), the name first. The fields a company made for its items join them.
  const shown = useRef<readonly string[]>([]);
  // «The size decides»: a column may leave the row only where the item it opens shows the same.
  const [pageLayout] = usePref<string>('items.page_layout');
  const spare = useMemo(() => spareItemColumns({ form, mine, mayWrite: canManage, recordOpen, pageLayout }), [form, mine, canManage, recordOpen, pageLayout]);
  const columns = useMemo<TableColumn<Row>[]>(() => {
    const figure = (item: Item) => figures.get(item.id);
    const has = (text: string | null | undefined): string | null => (text === undefined || text === null || text === '' ? null : text);
    const all: TableColumn<Row>[] = [
      {
        key: 'name',
        name: true,
        header: t('item.col.name'),
        // The number stands before the name while it has no column of its own, so the filter finds it too.
        value: ({ item }) => [item.name, item.sku ?? ''],
        render: ({ item, isVariant }) => {
          const archived = item.archived === true;
        const sku = item.sku;
        const count = isVariant || arranged ? 0 : (variantCount.get(item.id) ?? 0);
        const open = variantsView === 'open' || unfolded.has(item.id);
        return (
          <span className="item-name-cell">
            <span
              className={`item-name${isVariant && !arranged ? ' item-name--variant' : ''}${archived ? ' item-name--muted' : ''}`}
            >
              {!shown.current.includes('sku') && sku !== undefined && sku !== null && sku !== '' && <span className="item-sku">{sku}</span>}
              {item.name}
            </span>
            {count > 0 && variantsView === 'folded' && (
              <Tooltip content={t('item.variantsCount', { n: count })}>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm item-fold"
                  aria-expanded={open}
                  aria-label={t('item.variantsCount', { n: count })}
                  onClick={(event) => {
                    event.stopPropagation();
                    setUnfolded((cur) => {
                      const next = new Set(cur);
                      if (next.has(item.id)) next.delete(item.id);
                      else next.add(item.id);
                      return next;
                    });
                  }}
                >
                  <ChevronRightGlyph size={16} className={open ? 'item-fold__glyph item-fold__glyph--open' : 'item-fold__glyph'} />
                  {count}
                </button>
              </Tooltip>
            )}
            {item.status === 'draft' && <Status kind="pending" label={t('item.status.draft')} />}
            {archived && <Status kind="inactive" label={t('item.archived')} />}
          </span>
        );
      },
    },
      {
        key: 'sku',
        header: t('item.field.sku'),
        value: ({ item }) => has(item.sku),
        render: ({ item }) => (has(item.sku) !== null ? <span className="item-sku">{item.sku}</span> : null),
      },
      {
        key: 'category',
        plain: spare.has('category'),
        ...(categoryFilter === null ? {} : { meanwhile: 'away' as const }),
        kind: 'category',
        header: t('item.col.category'),
        value: ({ item }) => has(item.categoryId === undefined || item.categoryId === null ? null : categoryName.get(item.categoryId)),
      },
      { key: 'unit', plain: spare.has('unit'), line: 'end', kind: 'category', header: t('item.col.unit'), value: ({ item }) => (has(item.unit) === null ? null : unitLabel(item.unit as string)) },
      { key: 'stock', line: 'end', kind: 'number', unread: keepsStock && !read.stock, ...(stockRefused ? { readAgain: () => setStockTurn((n) => n + 1) } : {}), header: t('item.col.stock'), value: ({ item }) => (item.trackStock === true ? (onHand.get(item.id) ?? null) : null) },
      ...(figuresDenied
        ? []
        : ([
            ...(costsHidden || marginHidden ? [] : ([{
              key: 'margin',
              plain: spare.has('margin'),
              kind: 'number',
              unread: !read.figures,
              header: t('item.figures.margin'),
              value: ({ item }) => {
                const bp = figure(item)?.marginBp ?? null;
                return bp === null ? null : bp / 100;
              },
              render: ({ item }) => {
                const bp = figure(item)?.marginBp ?? null;
                return bp === null ? null : bpPct(bp);
              },
            }] satisfies TableColumn<Row>[])),
            {
              key: 'quantity',
              plain: spare.has('quantity'),
              kind: 'number',
              unread: !read.figures,
              header: t('item.figures.quantity'),
              value: ({ item }) => {
                const milli = figure(item)?.quantityMilli;
                return milli === undefined ? null : milli / 1000;
              },
            },
            {
              key: 'turnover',
              plain: spare.has('turnover'),
              kind: 'amount',
              unread: !read.figures,
              header: t('item.figures.turnover'),
              value: ({ item }) => {
                const f = figure(item);
                return f === undefined || f.netMinor === null || f.currency === null ? null : { minor: f.netMinor, currency: f.currency };
              },
            },
          ] satisfies TableColumn<Row>[])),
      {
        key: 'price',
        line: 'amount',
        kind: 'amount',
        header: t('item.col.price'), value: ({ item }) => ({ minor: item.defaultUnitPriceMinor, currency: item.currency ?? baseCurrency }),
        render: ({ item }) => <span className={item.archived === true ? 'item-name--muted' : undefined}><SignedAmount minor={item.defaultUnitPriceMinor} currency={item.currency ?? baseCurrency} plus={false} spaced /></span>,
      },
      {
        key: 'tax_code',
        line: 'named',
        ...(missingFilter === 'tax_code' || missingFilter === 'tax_code_invalid' ? { meanwhile: 'shown' as const } : {}),
        keyBefore: 'taxCode',
        kind: 'category',
        // US-D00.22: an item without a VAT code would invoice without VAT; the row says so by a mark, so the column is never taken for empty.
        header: t('item.col.taxCode'),
        blankLabel: t('item.missingTaxShort'),
        value: ({ item }) => ((item.defaultTaxCode ?? '') === '' ? null : shortTaxCode(vatByCode.get(item.defaultTaxCode as string), item.defaultTaxCode as string)),
        // K-19: the short rate ("8.1%") in the cell and the code's full name in a real tooltip.
        render: ({ item }) => {
          const taxCode = item.defaultTaxCode ?? '';
          if (taxCode === '')
            return (
              <Tooltip content={t('item.missingTaxCode')}>
                <span className="item-warn">
                  <Status kind="warn" label={t('item.missingTaxShort')} />
                </span>
              </Tooltip>
            );
          const vat = vatByCode.get(taxCode);
          return (
            <Tooltip content={vat?.label ?? taxCode}>
              <span className="item-tax">{shortTaxCode(vat, taxCode)}</span>
            </Tooltip>
          );
        },
      },
    ];
    return all;
  }, [t, figures, onHand, figuresDenied, costsHidden, marginHidden, read, keepsStock, stockRefused, categoryName, vatByCode, baseCurrency, variantCount, variantsView, unfolded, arranged, categoryFilter, missingFilter, spare]);
  // What a view can show: every item, a variant folded behind its parent too.
  const whole = useMemo<Row[]>(() => items.map((item) => ({ item, parent: item, isVariant: false })), [items]);
  const list = useTableList<Row>({
    id: 'items',
    // The gear of the price lists speaks of the price lists only.
    configurable: tab !== 'pricelists',
    columns,
    rows,
    rowKey: rowId,
    loads: 'all',
    keep,
    defaultSort: LIST_SORTS[listSort],
    choice: COLUMN_CHOICE,
    rest: 'page',
    views: ITEM_VIEWS,
    namesOnPage: true,
    whole,
    customFields: ITEM_FIELDS,
  });
  shown.current = list.layout.shown;
  const names = useViewNames(list);
  const { state: heads, activeCount } = list.view;
  useEffect(() => setArranged(heads.sort !== null || activeCount > 0), [heads.sort, activeCount]);
  // One count for all: a variant folded behind its parent is an item too, so sorting or filtering never changes the number.
  const drawn = new Set(rows.map(({ item }) => item.id));
  const folded = listed.filter((item) => !drawn.has(item.id));
  const foldedKept = folded.filter((item) => {
    const parent = items.find((i) => i.id === item.variantOfId);
    return parent !== undefined && keep({ item, parent, isVariant: true });
  });
  const count = { count: list.count.count + foldedKept.length, countOf: items.length };
  // «Previous» and «next» on the item page walk what stands here.
  useEffect(() => {
    if (workspaceId === null || list.waiting) return;
    tellListed(workspaceId, list.rows.flatMap(({ item }) => [item.id, ...foldedKept.filter((v) => v.variantOfId === item.id).map((v) => v.id)]));
  });
  const pick = useTablePick(list, { label: ({ item }) => t('item.bulk.select', { name: item.name }), allLabel: t('item.bulk.selectAll') });

  // What one company does not show says nothing about the next one.
  useEffect(() => {
    setFiguresDenied(false);
    setMarginHidden(false);
  }, [workspaceId]);

  // US-D00.9: the figure columns read `item_sales_summary` once for the whole list, only while one is shown.
  const wantsFigures = list.layout.shown.some((c) => c === 'quantity' || c === 'turnover' || c === 'margin');
  useEffect(() => {
    if (!wantsFigures || workspaceId === null || items.length === 0) return;
    let live = true;
    void client.call('item_sales_summary', { workspaceId, period: statsPeriod }).then(({ body }) => {
      if (!live) return;
      setFiguresDenied(isErr(body) && body.error === 'permission_denied');
      if (isErr(body)) return;
      setMarginHidden(body.costsVisible === false);
      setRead((was) => ({ ...was, figures: true }));
      const map = new Map<string, { quantityMilli: number; netMinor: number | null; currency: string | null; marginBp: number | null }>();
      for (const f of asArray<{ itemId: string; quantityMilli: number; byCurrency: { currency: string; netMinor: number; marginBp: number | null }[] }>(body.items)) {
        const c = f.byCurrency.find((x) => x.currency === baseCurrency) ?? f.byCurrency[0];
        map.set(f.itemId, { quantityMilli: f.quantityMilli, netMinor: c?.netMinor ?? null, currency: c?.currency ?? null, marginBp: c?.marginBp ?? null });
      }
      setFigures(map);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, wantsFigures, statsPeriod, baseCurrency, items]);

  // The Bestand column reads D01's on-hand once for the list, only while it is shown, or folded because nothing came yet.
  // Without an answer the list stands without that column and says so.
  const wantsStock = keepsStock && list.layout.entries.some((e) => e.key === 'stock' && (e.on || e.folded === true));
  useEffect(() => {
    if (!wantsStock || workspaceId === null) return;
    let live = true;
    void client.call('stock_on_hand', { workspaceId }).then(({ body }) => {
      if (!live) return;
      setStockRefused(isErr(body));
      if (isErr(body)) return;
      const map = new Map<string, number>();
      for (const r of asArray<{ itemId: string; onHand: number }>(body.rows)) map.set(r.itemId, (map.get(r.itemId) ?? 0) + r.onHand);
      setOnHand(map);
      setRead((was) => ({ ...was, stock: true }));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, wantsStock, items, stockTurn]);

  /**
   * The label a row PRINTS for a unit, which is what a search has to match.
   *
   * A09 stored `unit` as free text and D00 narrowed it to the ITEM_UNITS enum, so the stored value is
   * `hour` while the row reads `Stunde`. `matchesSearch` matched the stored code only, so typing what
   * was on screen returned nothing. It now takes this resolver and matches both.
   */
  function unitLabel(unit: string): string {
    return (ITEM_UNITS as readonly string[]).includes(unit) ? t(`item.unit.${unit}`) : unit;
  }

  async function archive(item: Item) {
    setRowError(null);
    const resp = await client.call('archive_item', { workspaceId, itemId: item.id });
    if (isErr(resp.body)) setRowError({ err: resp.body, item });
    else void load();
  }

  async function unarchive(item: Item) {
    setRowError(null);
    const resp = await client.call('unarchive_item', { workspaceId, itemId: item.id });
    if (isErr(resp.body)) setRowError({ err: resp.body, item });
    else void load();
  }

  async function remove(item: Item) {
    setRowError(null);
    setPending(null);
    const resp = await client.call('delete_item', { workspaceId, itemId: item.id, idempotencyKey: `del-${item.id}` });
    if (isErr(resp.body)) setRowError({ err: resp.body, item });
    else void load();
  }

  /**
   * D00 S5a: archive is one recorded bulk act (`items_bulk_update` with `archive: true`): a dry run for the digest,
   * then the commit. Delete stays one `delete_item` per item, each refusal named (final, never a bulk act).
   */
  async function bulkAct(body: Record<string, unknown>): Promise<string | null> {
    setRowError(null);
    const dry = await client.call('items_bulk_update', { workspaceId, ...body, dryRun: true });
    if (isErr(dry.body)) {
      setRowError({ err: dry.body });
      return null;
    }
    const digest = String((dry.body as { digest?: unknown }).digest ?? '');
    const done = await client.call('items_bulk_update', { workspaceId, ...body, digest, idempotencyKey: `bulk-${digest.slice(0, 16)}` });
    if (isErr(done.body)) {
      setRowError({ err: done.body });
      return null;
    }
    return String((done.body as { actId?: unknown }).actId ?? '');
  }

  async function archiveSelected() {
    const ids = [...pick.keys];
    const actId = await bulkAct({ itemIds: ids, archive: true });
    if (actId !== null) setLastAct({ id: actId, n: ids.length });
    pick.clear();
    void load();
  }

  /** The way back of the last act: the revert dry run, a partial revert only on the person's yes. */
  async function undoLast(confirmPartial = false) {
    if (lastAct === null) return;
    setRowError(null);
    const dry = await client.call('items_bulk_update', { workspaceId, revertOf: lastAct.id, dryRun: true });
    if (isErr(dry.body)) {
      setRowError({ err: dry.body });
      return;
    }
    const body = dry.body as { digest?: unknown; refused?: unknown[] };
    const digest = String(body.digest ?? '');
    const refused = Array.isArray(body.refused) ? body.refused.length : 0;
    if (refused > 0 && !confirmPartial) {
      setPartialRevert({ digest, refused });
      return;
    }
    setPartialRevert(null);
    const done = await client.call('items_bulk_update', {
      workspaceId,
      revertOf: lastAct.id,
      digest,
      ...(confirmPartial ? { confirmPartial: true } : {}),
      idempotencyKey: `revert-${lastAct.id}`,
    });
    if (isErr(done.body)) setRowError({ err: done.body });
    else setLastAct(null);
    void load();
  }

  async function deleteSelected() {
    setBulkDelete(false);
    setRowError(null);
    for (const id of pick.keys) {
      const resp = await client.call('delete_item', { workspaceId, itemId: id, idempotencyKey: `del-${id}` });
      if (isErr(resp.body)) setRowError({ err: resp.body, item: items.find((i) => i.id === id) });
    }
    pick.clear();
    void load();
  }

  async function upsertCategory(input: { categoryId?: string; name: string; parentId?: string }) {
    setRowError(null);
    const resp = await client.call('item_categories_upsert', {
      workspaceId,
      ...input,
      idempotencyKey: idemKey('cat'),
    });
    if (isErr(resp.body)) setRowError({ err: resp.body });
    else void load();
  }

  // Create and rename open the in-app dialog rather than `window.prompt`; the write happens on the
  // dialog's confirm (see `confirmCategoryPrompt`), which carries the trimmed, validated name.
  function createCategory(parent?: Category) {
    setRowError(null);
    setCategoryPrompt({ mode: 'create', parent });
  }

  function renameCategory(category: Category) {
    setRowError(null);
    setCategoryPrompt({ mode: 'rename', category });
  }

  /** The dialog confirmed with a non-empty, already-trimmed `name`. */
  function confirmCategoryPrompt(name: string) {
    if (categoryPrompt === null) return;
    if (categoryPrompt.mode === 'create') {
      const parent = categoryPrompt.parent;
      void upsertCategory(parent === undefined ? { name } : { name, parentId: parent.id });
    } else if (name !== categoryPrompt.category.name) {
      // A rename to the unchanged name is a no-op, exactly as the prompt version treated it.
      void upsertCategory({ categoryId: categoryPrompt.category.id, name });
    }
    setCategoryPrompt(null);
  }

  async function removeCategory(category: Category) {
    setRowError(null);
    setPending(null);
    const resp = await client.call('item_categories_delete', {
      workspaceId,
      categoryId: category.id,
      idempotencyKey: idemKey('catdel'),
    });
    if (isErr(resp.body)) {
      setRowError({ err: resp.body });
      return;
    }
    // A filter pointing at a category that no longer exists would show an empty catalog with no way
    // back that reads as an explanation, so the filter goes back to "Alle Artikel" with it.
    if (categoryFilter === category.id) setCategoryFilter(null);
    void load();
  }

  const stopPicking = () => {
    pick.clear();
    setPicking(false);
    // The bar goes with the ticks: the focus is then on the list, not on the page.
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.items thead input[type="checkbox"], .items .phone-rows__open')?.focus());
  };
  // Filters no head of the list carries (US-D00.22): each is a switch behind the three dots, and a chip over the list while it is on.
  const oneOf = (key: string, value: string | null, set: (next: string | null) => void, options: readonly [string, string][]) =>
    options.map(([option, label]) => ({ key: `${key}:${option}`, label, on: value === option, set: (on: boolean) => set(on ? option : null) }));
  const facets = [
    ...oneOf('status', statusFilter, setStatusFilter, [
      ['active', t('item.status.active')],
      ['draft', t('item.status.draft')],
    ]),
    ...oneOf('missing', missingFilter, setMissingFilter, [
      ['tax_code', t('item.filter.missingTax')],
      ['tax_code_invalid', t('item.filter.invalidTax')],
      ['revenue_account', t('item.filter.missingAccount')],
    ]),
    { key: 'archived', label: t('item.showArchived'), on: showArchived, set: setShowArchived },
  ];
  const chosenCategory = categoryFilter === null ? undefined : categoryName.get(categoryFilter);
  const chips = [
    ...(chosenCategory !== undefined && !(categoriesBeside && !phone) && !docked ? [{ key: 'category', label: chosenCategory, clear: () => setCategoryFilter(null) }] : []),
    ...facets.filter((f) => f.on).map((f) => ({ key: f.key, label: f.label, clear: () => f.set(false) })),
  ];
  const clearPage = () => {
    setSearch('');
    setStatusFilter(null);
    setMissingFilter(null);
    setCategoryFilter(null);
  };
  const more: OverflowMenuItem[] = [
    ...(phone && canManage
      ? [
          { key: 'new', glyph: menuGlyph('add'), label: t('item.new'), onSelect: openCreate },
          ...(phoneRows ? [{ key: 'pick', glyph: menuGlyph('done'), label: t('item.pick'), onSelect: () => setPicking(true) }] : []),
        ]
      : []),
    ...facets.map((f) => ({ key: f.key, label: f.label, checked: f.on, toggle: true, group: t('item.filter.title'), onSelect: () => f.set(!f.on) })),
    ...(categoriesBeside ? [] : [{ key: 'categories', glyph: <TagGlyph size={16} />, label: t('item.categories'), rule: true, onSelect: () => panel.open('categories') }]),
    { key: 'pricelists', glyph: <ListGlyph size={16} />, label: t('pricelists.tab.title'), rule: categoriesBeside, onSelect: () => setTab('pricelists') },
    ...(canManage ? [{ key: 'import', glyph: menuGlyph('import'), label: t('item.import.open'), onSelect: () => setImporting(true) }] : []),
    ...(list.view.enabled ? [{ key: 'signs', glyph: menuGlyph('info'), label: t('item.signs'), onSelect: () => setSigns(true) }] : []),
    ...headHelp.more,
  ];

  // The header is the one block every state shares, so it is rendered once here and reused by the
  // early returns below rather than copy-pasted into each of them (SurfaceHeader, D118 B2).
  const header = (list_?: { count?: TableList<Row>['count'] }) => (
    <SurfaceHeader
      title={t('item.title')}
      help={list_ === undefined ? <SurfaceHelp surface="Items" /> : headHelp.help}
      {...(list_ === undefined ? {} : { titleMenu: names.titleMenu, ...(names.bar === undefined ? {} : { toolbar: names.bar }) })}
      {...(list_ !== undefined && canManage && (pick.rows.length > 0 || picking) ? { instead: selectionBar } : {})}
      actions={
        <>
          {list_ !== undefined && <HeadSearch value={search} onChange={setSearch} label={t('item.search')} small />}
          {list_ !== undefined && phoneRows && <HeaderFilterButton view={list.view} />}
          {figuresDenied && <IconButton icon="info" small name={t('item.figures.deniedName')} context={t('item.figures.denied')} />}
          {list_ !== undefined && canManage && !phone && (
            <button type="button" className="btn btn--primary" onClick={openCreate}>
              {t('item.new')}
            </button>
          )}
          {list_ !== undefined && <OverflowMenu label={t('item.more')} items={more} dense />}
          <ItemsGear costsHidden={costsHidden || marginHidden} />
        </>
      }
      {...list_?.count}
    />
  );
  const selectionBar = (
    <div className="item-pick" role="toolbar" aria-label={t('item.bulk.label')}>
      <IconButton icon="close" small name={t('item.bulk.clear')} context="" onClick={stopPicking} />
      <b className="item-pick__count" aria-live="polite">{t('item.bulk.count', { n: pick.rows.length })}</b>
      <IconButton icon="hide" small name={t('item.archive')} context={t('item.bulk.archiveContext', { n: pick.rows.length })} disabled={pick.rows.length === 0} onClick={() => void archiveSelected()} />
      <button type="button" className="btn btn--secondary" disabled={pick.rows.length === 0} onClick={() => setBulkSet(true)}>
        {t('item.bulk.change')}
      </button>
      <OverflowMenu label={t('item.bulk.more')} disabled={pick.rows.length === 0} dense items={[{ key: 'delete', glyph: menuGlyph('remove'), label: t('item.delete'), onSelect: () => setBulkDelete(true), danger: true }]} />
    </div>
  );

  if (workspaceId === null) {
    return (
      <div className="items">
        {header()}
        <NoWorkspaceState body={t('item.noWorkspaceHint')} />
      </div>
    );
  }

  if (denied) {
    return (
      <div className="items">
        {header()}
        <PermissionDenied />
      </div>
    );
  }

  if (error !== null) {
    return (
      <div className="items">
        {header()}
        <ErrorBanner error={error} onRetry={() => void load()} context="read" />
      </div>
    );
  }

  const hasItems = items.length > 0;
  const tree = categoryTree(categories);

  // The empty state is two distinct facts: a workspace with no items at all invites the first create,
  // while a filter or search that hides every row offers a way back. DataTable renders whichever this
  // resolves to when it has no rows.
  const emptyState = !hasItems ? (
    <EmptyState
      title={t('item.empty')}
      hint={t('item.emptyHint')}
      {...(canManage
        ? { action: { label: t('item.new'), onClick: openCreate } }
        : {})}
    />
  ) : (
    <EmptyState title={t('item.emptyFilter')} filtered={{ onClear: clearPage, clearLabel: t('item.clearFilter') }} />
  );
  // A search that finds nothing here says so under the heads, and what it finds beyond this view.
  const beyond = search.trim() === '' || (list.view.activeCount === 0 && list.views?.open == null) ? 0 : whole.filter(({ item }) => matchesSearch(item, search, unitLabel)).length;
  const noMatch =
    search.trim() !== '' ? (
      <div className="items-none">
        <span>{t('item.notHere', { q: search.trim() })}</span>
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => setSearch('')}>
          {t('item.clearSearch')}
        </button>
        {beyond > 0 && (
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => {
              setCategoryFilter(null);
              if (list.views?.open != null) list.views.show(null);
              else list.view.clearAll();
            }}
          >
            {t('item.inAll', { n: beyond })}
          </button>
        )}
      </div>
    ) : list.view.activeCount === 0 && (chips.length > 0 || categoryFilter !== null) ? (
      <div className="items-none">
        <span>{t('item.emptyFilter')}</span>
        <button type="button" className="btn btn--secondary btn--sm" onClick={clearPage}>
          {t('item.clearFilter')}
        </button>
      </div>
    ) : undefined;

  // K-21: the row opens the editor; every other verb sits behind ONE overflow, destructive last and
  // marked `danger`, like every other caller in the Studio (D15/C2). Without the right, the row opens
  // nothing and there is no overflow: the padlock hides writes rather than refusing them.
  const itemActions = (item: Item) =>
    item.archived === true
      ? [
          { key: 'unarchive', label: t('item.unarchive'), onSelect: () => void unarchive(item) },
          { key: 'delete', label: t('item.delete'), onSelect: () => setPending({ kind: 'item', item }), danger: true },
        ]
      : [
          { key: 'variant', label: t('item.action.create_variant'), onSelect: () => openVariant(item) },
          { key: 'archive', label: t('item.archive'), onSelect: () => void archive(item) },
          { key: 'delete', label: t('item.delete'), onSelect: () => setPending({ kind: 'item', item }), danger: true },
        ];

  const pickCategory = (id: string | null) => {
    setCategoryFilter(id);
    if (phone) panel.close();
    if (!categoriesOpen) return;
    setCategoriesOpen(false);
    fold.current?.focus();
  };
  const categoryNav = (
    <>
      <button
        type="button"
        className={`items-cat${categoryFilter === null ? ' items-cat--active' : ''}`}
        aria-current={categoryFilter === null ? 'true' : undefined}
        onClick={() => pickCategory(null)}
      >
        {t('item.allItems')}
      </button>
      {tree.map(({ root, children }) => (
        <div key={root.id}>
          <CategoryEntry
            category={root}
            isChild={false}
            canManage={canManage}
            active={categoryFilter === root.id}
            onSelect={() => pickCategory(root.id)}
            onAddChild={() => void createCategory(root)}
            onRename={() => void renameCategory(root)}
            onDelete={() => setPending({ kind: 'category', category: root })}
          />
          {children.map((child) => (
            <CategoryEntry
              key={child.id}
              category={child}
              isChild
              canManage={canManage}
              active={categoryFilter === child.id}
              onSelect={() => pickCategory(child.id)}
              onRename={() => void renameCategory(child)}
              onDelete={() => setPending({ kind: 'category', category: child })}
            />
          ))}
        </div>
      ))}
      {canManage && (
        <button type="button" className="btn btn--ghost btn--sm items-cat-add" onClick={() => void createCategory()}>
          {menuGlyph('add')}
          {t('item.newCategory')}
        </button>
      )}
    </>
  );
  const catalogPanel = (
    <div className="items-layout">
      {(names.side !== null || categoriesBeside) && (
        <div className="items-side">
          {names.side}
          {categoriesBeside && (
            <>
              {/* On a narrow page the categories are one line, the chosen one: the list comes first and has the width (Items.css). */}
              <button
                type="button"
                ref={fold}
                className="items-cat-fold"
                aria-label={`${t('item.categories')}: ${categoryFilter === null ? t('item.allItems') : (categoryName.get(categoryFilter) ?? '')}`}
                aria-expanded={categoriesOpen}
                aria-controls={categoriesId}
                onClick={() => setCategoriesOpen((now) => !now)}
              >
                <span className="items-cat-fold__name">{categoryFilter === null ? t('item.allItems') : categoryName.get(categoryFilter)}</span>
                <ChevronDownGlyph size={16} />
              </button>
              <nav id={categoriesId} className={`items-sidebar${categoriesOpen ? ' items-sidebar--open' : ''}`} aria-label={t('item.categories')}>
                <span className="items-cat-head" aria-hidden="true">
                  {t('item.categories')}
                </span>
                {categoryNav}
              </nav>
            </>
          )}
        </div>
      )}

      <div className="items-main" {...names.panel}>
        {chips.length > 0 && (
          <div className="items-chips" role="group" aria-label={t('item.filter.set')}>
            {chips.map((chip) => (
              <FacetChip key={chip.key} label={chip.label} onRemove={chip.clear} />
            ))}
          </div>
        )}

        {rowError !== null && <RowErrorBanner rowError={rowError} onArchive={archive} />}

        {canManage && pick.rows.length === 0 && lastAct !== null && (
          <div className="item-bulk" role="status">
            <b>{t('item.bulk.done', { n: lastAct.n })}</b>
            <IconButton icon="restore" small context={t('item.bulk.undoContext')} onClick={() => void undoLast()} />
            <IconButton icon="close" small context={t('item.bulk.clear')} onClick={() => setLastAct(null)} />
          </div>
        )}

        <MeasuredList>
          <ListRows
            list={list}
            loading={loading && items.length === 0}
            caption={t('item.tableCaption')}
            emptyState={emptyState}
            noMatch={noMatch}
            addColumn
            signs={false}
            picking={picking}
            {...(canManage ? { pick } : {})}
            onRowClick={({ item }) => (canManage ? openItem(item) : navigate(itemHref(item.id)))}
            rowLabel={({ item }) => item.name}
            rowActions={canManage ? ({ item }) => itemActions(item) : undefined}
            rowActionsLabel={({ item }) => t('item.rowActions', { name: item.name })}
          />
        </MeasuredList>
      </div>
    </div>
  );

  const priceLists = <PriceLists workspaceId={workspaceId} items={items} baseCurrency={baseCurrency} canManage={canManage} canApprove={canManage && canApprovePrice} />;

  const categoryList = (
    <nav className="items-cat-list" aria-label={t('item.categories')}>
      {categoryNav}
    </nav>
  );

  return (
    <Workspace
      panel={
        docked && tab !== 'pricelists' ? (
          <DockedPanel narrow title={t('item.categories')} onClose={panel.close}>
            {categoryList}
          </DockedPanel>
        ) : null
      }
    >
      <div className="items">
        {tab === 'pricelists' ? (
          <SurfaceHeader title={t('pricelists.tab.title')} back={{ path: '/items', label: t('item.title') }} actions={<TableGear />} />
        ) : (
          // Not read yet is not «0» (S14): the head counts once the list is here.
          header(loading && items.length === 0 ? {} : { count })
        )}
        {headHelp.panel}

        {tab === 'pricelists' ? priceLists : catalogPanel}

        {phone && panel.id === 'categories' && !categoriesBeside && (
          <DetailDrawer open title={t('item.categories')} closeLabel={t('item.close')} onClose={panel.close} trapActive={categoryPrompt === null && pending === null}>
            {categoryList}
          </DetailDrawer>
        )}

        {signs && (
          <Modal open title={t('item.signs')} closeLabel={t('item.close')} onClose={() => setSigns(false)}>
            <SignLegend signed={list.view.signed} />
          </Modal>
        )}

        {drawer !== null && (
          <ItemEditor
            mode={drawer.mode === 'edit' ? 'edit' : 'create'}
            workspaceId={workspaceId}
            accounts={accounts}
            vatCodes={vatCodes}
            categories={categories}
            item={drawer.mode === 'edit' ? drawer.item : undefined}
            variantOf={drawer.mode === 'variant' ? drawer.parent : undefined}
            baseCurrency={baseCurrency}
            onClose={() => setDrawer(null)}
            onSaved={() => void load()}
          />
        )}

        {bulkSet && workspaceId !== null && (
          <BulkSetDialog
            workspaceId={workspaceId}
            itemIds={[...pick.keys]}
            vatCodes={vatCodes}
            accounts={accounts}
            categories={categories}
            onClose={() => setBulkSet(false)}
            onDone={(actId) => {
              setLastAct({ id: actId, n: pick.rows.length });
              setBulkSet(false);
              pick.clear();
              void load();
            }}
          />
        )}

        {importing && workspaceId !== null && (
          <ImportDialog
            workspaceId={workspaceId}
            onClose={() => setImporting(false)}
            onDone={(actId, n) => {
              if (actId !== null) setLastAct({ id: actId, n });
              setImporting(false);
              void load();
            }}
          />
        )}

        {partialRevert !== null && (
          <ConfirmDialog
            message={t('item.bulk.confirmPartial', { n: partialRevert.refused })}
            confirmLabel={t('item.bulk.confirmPartialLabel')}
            cancelLabel={t('item.cancel')}
            onConfirm={() => void undoLast(true)}
            onCancel={() => setPartialRevert(null)}
          />
        )}

        {bulkDelete && (
          <ConfirmDialog
            message={t('item.bulk.confirmDelete', { n: pick.rows.length })}
            confirmLabel={t('item.confirmDeleteConfirm')}
            cancelLabel={t('item.cancel')}
            onConfirm={() => void deleteSelected()}
            onCancel={() => setBulkDelete(false)}
          />
        )}

        {pending !== null && pending.kind === 'item' && (
          <ConfirmDialog
            message={t('item.confirmDelete', { name: pending.item.name })}
            confirmLabel={t('item.confirmDeleteConfirm')}
            cancelLabel={t('item.cancel')}
            onConfirm={() => void remove(pending.item)}
            onCancel={() => setPending(null)}
          />
        )}

        {pending !== null && pending.kind === 'category' && (
          <ConfirmDialog
            message={t('item.confirmDeleteCategory', { name: pending.category.name })}
            confirmLabel={t('item.confirmDeleteCategoryConfirm')}
            cancelLabel={t('item.cancel')}
            onConfirm={() => void removeCategory(pending.category)}
            onCancel={() => setPending(null)}
          />
        )}

        {categoryPrompt !== null && (
          <CategoryDialog
            title={
              categoryPrompt.mode === 'create'
                ? categoryPrompt.parent === undefined
                  ? t('item.categoryNamePrompt')
                  : t('item.categoryChildPrompt', { name: categoryPrompt.parent.name })
                : t('item.categoryRenamePrompt', { name: categoryPrompt.category.name })
            }
            initialValue={categoryPrompt.mode === 'rename' ? categoryPrompt.category.name : ''}
            onConfirm={confirmCategoryPrompt}
            onCancel={() => setCategoryPrompt(null)}
          />
        )}
      </div>
    </Workspace>
  );
}

interface CategoryDialogProps {
  /** The already-resolved prompt copy, reused verbatim from the former `window.prompt` message. */
  title: string;
  /** Prefill (the current name on rename, empty on create). */
  initialValue: string;
  /** Called with the trimmed, non-empty name. */
  onConfirm: (name: string) => void;
  onCancel: () => void;
}

/**
 * The in-app replacement for `window.prompt` on category create/rename: a small themed text-field
 * dialog with confirm/cancel and inline validation, Items-local by design (D46: a broad shared
 * primitive would owe separate design review). It mirrors the surface's `ConfirmDialog` shell, so
 * the dialog role sits on a `div` (the modal-role guard forbids it on `aside`/`form`), and the field
 * takes focus on open. An empty name is refused inline rather than silently dropped.
 */
function CategoryDialog({ title, initialValue, onConfirm, onCancel }: CategoryDialogProps) {
  const t = useT();
  const titleId = useId();
  const inputId = useId();
  const errorId = useId();
  const [value, setValue] = useState(initialValue);
  const [touched, setTouched] = useState(false);
  const trimmed = value.trim();
  const invalid = trimmed === '';

  const submit = () => {
    if (invalid) {
      setTouched(true);
      return;
    }
    onConfirm(trimmed);
  };

  return (
    <div className="items-cat-dialog-overlay" role="presentation" onClick={onCancel}>
      <div
        className="items-cat-dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <label id={titleId} htmlFor={inputId} className="items-cat-dialog-title">
            {title}
          </label>
          <input
            id={inputId}
            type="text"
            className="field"
            value={value}
            autoFocus
            onChange={(event) => {
              setValue(event.target.value);
              if (touched) setTouched(false);
            }}
            aria-invalid={touched && invalid}
            aria-describedby={touched && invalid ? errorId : undefined}
          />
          {touched && invalid && (
            <p id={errorId} className="field-error" role="alert">
              {t('item.categoryNameRequired')}
            </p>
          )}
          <div className="items-cat-dialog-foot">
            <button type="button" className="btn btn--secondary" onClick={onCancel}>
              {t('item.cancel')}
            </button>
            <button type="submit" className="btn btn--primary">
              {t('item.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * One row-level rejection, with the alternative the engine's own payload implies.
 *
 * `item_referenced` is the case this exists for: the engine sends `refs` so the surface can name what
 * still points at the item, and archive is the documented way forward. Passing `message` rather than
 * letting `ErrorBanner` map the code also keeps the banner from classifying a deliberate, correct
 * refusal as `reportable` (D48): a working fence must not offer to be reported as a defect.
 */
function RowErrorBanner({ rowError, onArchive }: { rowError: NonNullable<RowError>; onArchive: (item: Item) => void }) {
  const t = useT();
  const { err, item } = rowError;
  if (err.error !== 'item_referenced') return <ErrorBanner error={err} />;

  const refs = Array.isArray(err.refs) ? (err.refs as string[]) : [];
  const named = refs.map((ref) => t(`item.ref.${ref}`)).join(', ');
  const message =
    refs.length > 0
      ? `${t('errors.item_referenced')} ${t('item.referencedBy', { refs: named })}`
      : t('errors.item_referenced');

  return (
    <>
      <ErrorBanner error={err} message={message} />
      {item !== undefined && item.archived !== true && (
        <button type="button" className="btn btn--secondary" onClick={() => onArchive(item)}>
          {t('item.archiveInstead')}
        </button>
      )}
    </>
  );
}

interface CategoryEntryProps {
  category: Category;
  isChild: boolean;
  /** A24 `manage_master_data` (F5): the maintenance menu is absent without it; the filter stays. */
  canManage: boolean;
  active: boolean;
  onSelect: () => void;
  /** Only a ROOT may take a child: the tree is exactly two levels (spec §6b, a fixed invariant). */
  onAddChild?: () => void;
  onRename: () => void;
  onDelete: () => void;
}

/**
 * One category in the sidebar: the filter, plus the actions that maintain it.
 *
 * The filter and the menu are siblings rather than one nested inside the other, because a button
 * inside a button is not valid HTML and the menu trigger IS a button.
 */
function CategoryEntry({ category, isChild, canManage, active, onSelect, onAddChild, onRename, onDelete }: CategoryEntryProps) {
  const t = useT();
  const name = useCut();
  const actions = [
    ...(onAddChild !== undefined
      ? [{ key: 'child', glyph: menuGlyph('add'), label: t('item.categoryNewChild'), onSelect: onAddChild }]
      : []),
    { key: 'rename', glyph: menuGlyph('edit'), label: t('item.categoryRename'), onSelect: onRename },
    // Destructive last, and coloured only once the menu is open (D15/C2).
    { key: 'delete', glyph: menuGlyph('remove'), label: t('item.categoryDelete'), onSelect: onDelete, danger: true },
  ];
  const filter = (
    <button
      type="button"
      className={`items-cat${isChild ? ' items-cat--child' : ''}${active ? ' items-cat--active' : ''}`}
      aria-current={active ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="items-cat__name" ref={name.ref}>
        {category.name}
      </span>
    </button>
  );
  return (
    <div className="items-cat-entry">
      <Tooltip content={name.cut ? category.name : null}>
        {filter}
      </Tooltip>
      {canManage && (
        <OverflowMenu quiet label={t('item.categoryActions', { name: category.name })} items={actions} dense />
      )}
    </div>
  );
}
