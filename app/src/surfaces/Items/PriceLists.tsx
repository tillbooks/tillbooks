/**
 * The Preislisten tab (D00 US-D00.4): the operator twin of the price-list verbs.
 *
 * Create a price list scoped to a segment or a contact, add append-only prices per item from a
 * validFrom date, remove a price or a whole list, and preview the resolved price for an item and
 * contact (the agent-primary `price_resolve`, precedence contact then segment then base). Prices
 * render through the P11 formatMoney helper; the entered amount is parsed to integer Rappen once at
 * the edge (P2), and a Swiss comma decimal is accepted there.
 *
 * ## FIVE STATES, AND WHY THE EMPTY ONE USED TO LIE TWICE (2026-07-30)
 *
 * `lists.length === 0` rendered `EmptyState` unconditionally, so "Noch keine Preislisten" was on
 * screen WHILE `price_lists_list` was in flight, and again NEXT TO the error banner when that read was
 * refused. Both readings are false and the second is the dangerous one: "you have no price lists" and
 * "we could not read your price lists" are opposite facts, and the operator acts on the first.
 *
 * A denied read had no state of its own either. `Items.tsx` inspects `list_items` for
 * `permission_denied`, so the padlock panel was unreachable from this tab even though
 * `price_lists_list` gates on `read_master_data` exactly like every other read here.
 *
 * ## NO DEAD-END PRIMARY (D15/C3)
 *
 * `createList`, `addPrice` and `preview` each `return`ed silently on incomplete input: an enabled
 * button that does nothing and says nothing, which is the one outcome the canon has no name for
 * because there is nothing to name. Every one of them is now honestly DISABLED with the missing
 * precondition beside it, the pattern `/periods` established and `ItemEditor` already followed.
 * `addPrice` was the worst of the three, because `12,50` is how a Swiss operator types twelve francs
 * fifty and the button simply went dead on it.
 */
import { useCallback, useEffect, useMemo, useId, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT, useTStrict, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { EmptyState, ErrorBanner, PermissionDenied, Skeleton } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { useJustAdded, useTableList, type TableColumn } from '../../components/TableList';
import { Status } from '../../components/Status';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import type { Err } from '../../lib/client';
import {
  idemKey,
  isIsoDay,
  parseAmountToMinor,
  type ContactOption,
  type Item,
  type PriceList,
  type PriceRow,
} from './model';

export interface PriceListsProps {
  workspaceId: string;
  items: Item[];
  baseCurrency: string;
  /**
   * A24 `manage_master_data` (F5): every price-list write is gated on it, so the create panel, the
   * set-price form and both delete overflows are ABSENT without it. The lists, the price rows and
   * the resolver stay: they are reads.
   */
  canManage: boolean;
  /** D00 G1 (row preis-approve): the actor holds approve_price beside manage_master_data; else accept and reject are locked. */
  canApprove?: boolean;
}

/** A pending destructive act on this tab: a whole list, or one item's price inside a list. */
type Pending = { kind: 'list'; list: PriceList } | { kind: 'price'; row: PriceRow; name: string } | null;

const listKey = (l: PriceList): string => l.id;
const priceKey = (p: PriceRow): string => p.id;
const NO_LISTS: PriceList[] = [];
const NO_PRICES: PriceRow[] = [];

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function PriceLists({ workspaceId, items, baseCurrency, canManage, canApprove = false }: PriceListsProps) {
  const t = useT();
  const tStrict = useTStrict();
  const client = useClient();
  const noteId = useId();

  /**
   * The lists, or `null` while `price_lists_list` has not answered SUCCESSFULLY.
   *
   * Not `[]`, and the distinction is the whole of finding 4: an empty array cannot tell "this workspace
   * has no price lists" from "we could not read them", and the tab used to render the empty state for
   * both, once during the load and once beside the error banner. A type that cannot represent the
   * confusion is cheaper than remembering to check a second flag.
   */
  const [lists, setLists] = useState<PriceList[] | null>(null);
  const [contacts, setContacts] = useState<ContactOption[]>([]);
  /** Whether the contact register could be read at all. False degrades the picker to a typed id (P9). */
  const [contactsReadable, setContactsReadable] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  // null while the chosen list is read: nobody knows yet that it holds no price.
  const [prices, setPrices] = useState<PriceRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const [pending, setPending] = useState<Pending>(null);

  // Create-list form.
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'segment' | 'contact'>('segment');
  const [scopeValue, setScopeValue] = useState('');

  // Set-price form.
  const [priceItemId, setPriceItemId] = useState('');
  const [priceAmount, setPriceAmount] = useState('');
  const [validFrom, setValidFrom] = useState('');
  // D00 G1 (US-D00.48): an optional end day and quantity break; empty sends nothing (a row of today).
  const [validTo, setValidTo] = useState('');
  const [minQty, setMinQty] = useState('');

  // Resolve preview.
  const [resolveItemId, setResolveItemId] = useState('');
  const [resolveContactId, setResolveContactId] = useState('');
  const [resolveResult, setResolveResult] = useState<{ priceMinor: number; currency: string; source: string } | null>(
    null,
  );

  const loadLists = useCallback(async () => {
    setLoading(true);
    setError(null);
    setDenied(false);
    const [listsResp, contactsResp] = await Promise.all([
      client.call('price_lists_list', { workspaceId }),
      client.call('list_contacts', { workspaceId }),
    ]);

    if (isErr(listsResp.body)) {
      // The same test `Items.tsx` applies to `list_items`: a missing right is its own state, not a
      // banner that reads like a malfunction.
      if (listsResp.body.error === 'permission_denied' || listsResp.status === 403) setDenied(true);
      else setError(listsResp.body);
      setLoading(false);
      return;
    }
    setLists(asArray<PriceList>(listsResp.body.priceLists));
    // The contact register is a SEPARATE right (`read_master_data` over contacts) and a separate
    // capability's surface. Failing to read it degrades the picker; it never takes this tab down.
    setContactsReadable(!isErr(contactsResp.body));
    setContacts(isErr(contactsResp.body) ? [] : asArray<ContactOption>(contactsResp.body.contacts));
    setLoading(false);
  }, [client, workspaceId]);

  /** The list whose prices are asked for: an answer for the one just left is not shown under another name. */
  const asked = useRef<string | null>(null);
  const loadPrices = useCallback(
    async (listId: string) => {
      const resp = await client.call('price_lists_get', { workspaceId, priceListId: listId });
      if (asked.current !== listId) return;
      if (isErr(resp.body)) setError(resp.body);
      else setPrices(asArray<PriceRow>(resp.body.prices));
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadLists();
  }, [loadLists]);

  useEffect(() => {
    asked.current = selected;
    setPrices(null);
    if (selected !== null) void loadPrices(selected);
  }, [selected, loadPrices]);

  /** The contacts that already hold a price list: one scope holds at most one (F4, `scope_taken`). */
  const listedContactIds = useMemo(
    () =>
      new Set(
        (lists ?? []).map((l) => l.contactId).filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    [lists],
  );

  const itemName = useMemo(() => new Map(items.map((i) => [i.id, i.name] as const)), [items]);
  const contactName = useMemo(() => new Map(contacts.map((c) => [c.id, c.name] as const)), [contacts]);

  const listColumns = useMemo<TableColumn<PriceList>[]>(() => {
    const ofContact = (l: PriceList) => l.contactId !== undefined && l.contactId !== null;
    return [
      { key: 'name', name: true, header: t('item.name'), value: (l) => l.name },
      { key: 'scope', kind: 'category', header: t('pricelists.scopeLabel'), value: (l) => t(ofContact(l) ? 'pricelists.scope.contact' : 'pricelists.scope.segment') },
      { key: 'for', header: t('pricelists.for'), value: (l) => l.segment ?? (ofContact(l) ? (contactName.get(l.contactId as string) ?? l.contactId) : null) },
    ];
  }, [t, contactName]);
  const listsTable = useTableList<PriceList>({
    id: 'price-lists',
    headId: `price-lists.${workspaceId}`,
    name: t('pricelists.tab.title'),
    columns: listColumns,
    rows: lists ?? NO_LISTS,
    rowKey: listKey,
    loads: 'all',
  });
  const listAdded = useJustAdded(listsTable);

  const anyState = (prices ?? NO_PRICES).some((p) => rowStatus(p) !== null);
  const priceColumns = useMemo<TableColumn<PriceRow>[]>(
    () => [
      { key: 'item', name: true, header: t('pricelists.item'), value: (p) => itemName.get(p.itemId) ?? p.itemId },
      { key: 'price', always: true, kind: 'amount', header: t('item.field.sales_price'), value: (p) => ({ minor: p.priceMinor, currency: p.currency }) },
      { key: 'from', kind: 'date', header: t('pricelists.field.valid_from'), value: (p) => p.validFrom },
      { key: 'to', kind: 'date', header: t('pricelists.field.valid_to'), value: (p) => p.validTo ?? null },
      {
        key: 'minQty',
        kind: 'number',
        header: t('pricelists.field.min_qty'),
        value: (p) => (p.minQtyMilli === undefined ? null : p.minQtyMilli / 1000),
        render: (p) => (p.minQtyMilli === undefined ? null : `${p.minQtyMilli / 1000}${p.unit !== undefined ? ` ${p.unit}` : ''}`),
      },
      {
        key: 'status',
        kind: 'status',
        // A price that waits or was refused must never read like one that holds, so its mark cannot be switched off.
        always: anyState,
        header: t('pricelists.state'),
        value: (p) => {
          const state = rowStatus(p);
          return state === null ? null : t(`pricelists.status.${state}`);
        },
        render: (p) => {
          const state = rowStatus(p);
          return state === null ? null : <Status kind={state === 'rejected' ? 'danger' : 'pending'} label={t(`pricelists.status.${state}`)} />;
        },
      },
    ],
    [t, itemName, anyState],
  );
  const pricesTable = useTableList<PriceRow>({
    id: 'price-list-prices',
    // Another list holds other items: a filter ends with the list it was set on.
    headId: `price-list-prices.${workspaceId}.${selected ?? ''}`,
    name: t('pricelists.prices'),
    columns: priceColumns,
    rows: prices ?? NO_PRICES,
    rowKey: priceKey,
    loads: 'all',
    remember: false,
    configurable: selected !== null,
  });
  const priceAdded = useJustAdded(pricesTable);

  async function createList() {
    setError(null);
    const resp = await client.call('price_lists_upsert', {
      workspaceId,
      name: name.trim(),
      contactId: scope === 'contact' ? scopeValue.trim() : undefined,
      segment: scope === 'segment' ? scopeValue.trim() : undefined,
      idempotencyKey: idemKey('pl'),
    });
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    setName('');
    setScopeValue('');
    listAdded((resp.body.priceList as { id?: string } | undefined)?.id);
    void loadLists();
  }

  async function addPrice() {
    if (selected === null) return;
    setError(null);
    const priceMinor = parseAmountToMinor(priceAmount);
    if (priceMinor === null) return;
    const resp = await client.call('price_lists_set_price', {
      workspaceId,
      priceListId: selected,
      itemId: priceItemId,
      priceMinor,
      validFrom: validFrom.trim(),
      ...(validTo.trim() !== '' ? { validTo: validTo.trim() } : {}),
      ...(minQtyMilli(minQty) !== null ? { minQtyMilli: minQtyMilli(minQty) } : {}),
      idempotencyKey: idemKey('plp'),
    });
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    setPriceAmount('');
    priceAdded((resp.body.priceListItem as { id?: string } | undefined)?.id);
    void loadPrices(selected);
  }

  /**
   * Remove one item's price from the selected list.
   *
   * Deliberately the WHOLE per-item history in this list rather than the one dated row the operator
   * clicked: that is what makes `price_resolve` fall through to the next scope, and it is what a person
   * looking at a list means by "take this item off it". Retracting a single dated row is the engine's
   * `validFrom` arm and belongs to a price-history editor, which this tab is not yet.
   */
  async function removePrice(row: PriceRow) {
    if (selected === null) return;
    setError(null);
    setPending(null);
    const resp = await client.call('price_lists_unset_price', {
      workspaceId,
      priceListId: selected,
      itemId: row.itemId,
      idempotencyKey: idemKey('plup'),
    });
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    void loadPrices(selected);
  }

  /** The act takes every dated price of the item, so the question counts them all and names those a filter hides. */
  function unsetMessage(row: PriceRow, name: string): string {
    const count = (prices ?? NO_PRICES).filter((p) => p.itemId === row.itemId).length;
    if (count < 2) return t('pricelists.confirmUnset', { name });
    const hidden = count - pricesTable.rows.filter((p) => p.itemId === row.itemId).length;
    return `${t('pricelists.confirmUnsetMany', { count, name })}${hidden > 0 ? ` ${t('pricelists.confirmUnsetHidden', { hidden })}` : ''}`;
  }

  /** D00 G1: the second person accepts or rejects a waiting row (or a waiting removal). */
  async function decide(row: PriceRow, decision: 'accept' | 'reject') {
    if (selected === null) return;
    setError(null);
    const resp = await client.call('price_change_decide', {
      workspaceId,
      priceRowId: row.id,
      decision,
      idempotencyKey: idemKey('pcd'),
    });
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    void loadPrices(selected);
  }

  async function removeList(list: PriceList) {
    setError(null);
    setPending(null);
    const resp = await client.call('price_lists_delete', {
      workspaceId,
      priceListId: list.id,
      idempotencyKey: idemKey('pld'),
    });
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    // A price editor pointed at a list that no longer exists would read its rows for ever and get
    // `not_found`, so the selection goes with the list.
    if (selected === list.id) setSelected(null);
    void loadLists();
  }

  async function preview() {
    setError(null);
    setResolveResult(null);
    const resp = await client.call('price_resolve', {
      workspaceId,
      itemId: resolveItemId,
      contactId: resolveContactId.trim() === '' ? undefined : resolveContactId.trim(),
    });
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    const body = resp.body as unknown as { priceMinor: number; currency: string; source: string };
    setResolveResult({ priceMinor: body.priceMinor, currency: body.currency, source: body.source });
  }


  /**
   * Why each primary is unavailable, or null when it is ready. One string per precondition (D15/C3),
   * and the FIRST missing one, because a person fixes them in order and three notes at once is noise.
   */
  const createBlocked =
    name.trim() === ''
      ? t('pricelists.needName')
      : scopeValue.trim() === ''
        ? scope === 'contact'
          ? t('pricelists.needContact')
          : t('pricelists.needSegment')
        : null;
  const addPriceBlocked =
    priceItemId === ''
      ? t('pricelists.needItem')
      : parseAmountToMinor(priceAmount) === null
        ? t('pricelists.needAmount')
        : !isIsoDay(validFrom)
          ? t('pricelists.needValidFrom')
          : validTo.trim() !== '' && (!isIsoDay(validTo) || validTo.trim() < validFrom.trim())
            ? t('pricelists.needValidTo')
            : minQty.trim() !== '' && minQtyMilli(minQty) === null
              ? t('pricelists.needMinQty')
              : null;
  const previewBlocked = resolveItemId === '' ? t('pricelists.needResolveItem') : null;

  if (loading) {
    return (
      <div className="pricelists">
        <Skeleton rows={4} height={36} />
      </div>
    );
  }

  if (denied) {
    return (
      <div className="pricelists">
        <PermissionDenied />
      </div>
    );
  }

  return (
    <div className="pricelists">
      {error !== null && <ErrorBanner error={error} message={scopeTakenMessage(error, lists ?? [], t)} />}

      {canManage && (
      <div className="pricelists-create form-stack">
        <h2 className="form-section-title">{t('pricelists.action.create')}</h2>
        <div className="item-row2">
          <Field label={t('item.name')}>
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t('pricelists.scopeLabel')}>
            <Select
              value={scope}
              onChange={(value) => {
                setScope(value as 'segment' | 'contact');
                // The two arms hold different kinds of value (an id and a free word), so carrying one
                // across would send a segment named after a contact id.
                setScopeValue('');
              }}
              options={[
                { value: 'segment', label: t('pricelists.scope.segment') },
                { value: 'contact', label: t('pricelists.scope.contact') },
              ]}
              ariaLabel={t('pricelists.scopeLabel')}
            />
          </Field>
        </div>
        <Field label={scope === 'contact' ? t('pricelists.scope.contact') : t('pricelists.scope.segment')}>
          {scope === 'contact' && contactsReadable ? (
            <Select
              value={scopeValue}
              onChange={(value) => setScopeValue(value)}
              options={[
                { value: '', label: t('pricelists.contactNone') },
                ...contacts.map((c) => {
                  // One scope holds at most one list (F4): offering a contact that already has one would
                  // be offering a call the engine refuses with `scope_taken`.
                  const taken = listedContactIds.has(c.id);
                  return {
                    value: c.id,
                    label: taken ? t('pricelists.contactTaken', { name: c.name }) : c.name,
                    disabled: taken,
                  };
                }),
              ]}
              ariaLabel={t('pricelists.scope.contact')}
            />
          ) : (
            <input
              className="field"
              value={scopeValue}
              onChange={(e) => setScopeValue(e.target.value)}
            />
          )}
        </Field>
        <div className="pricelists-action form-actions">
          <button
            type="button"
            className="btn btn--primary"
            disabled={createBlocked !== null}
            aria-describedby={createBlocked !== null ? `${noteId}-create` : undefined}
            onClick={() => void createList()}
          >
            {t('pricelists.action.create')}
          </button>
          {createBlocked !== null && (
            <IconButton
              icon="info"
              small
              context={<span id={`${noteId}-create`}>{createBlocked}</span>}
            />
          )}
        </div>
      </div>
      )}

      {lists === null ? null : lists.length === 0 ? (
        // No action on purpose: the create form stands directly above, so a second "Preisliste
        // anlegen" would be the same control twice on one screen.
        <EmptyState title={t('pricelists.empty')} hint={t('pricelists.emptyHint')} />
      ) : (
        <DataTable
          list={listsTable}
          caption={t('pricelists.tab.title')}
          onRowClick={(list) => setSelected(selected === list.id ? null : list.id)}
          rowLabel={(list) => list.name}
          // The list whose prices show below is the current row (K-22).
          isRowCurrent={(list) => list.id === selected}
          {...(canManage
            ? {
                rowActionsLabel: (list: PriceList) => t('pricelists.listActions', { name: list.name }),
                rowActions: (list: PriceList) => [
                  { key: 'delete', label: t('pricelists.action.delete'), onSelect: () => setPending({ kind: 'list', list }), danger: true },
                ],
              }
            : {})}
        />
      )}

      {selected !== null && (
        <div className="pricelists-prices form-stack">
          <h2 className="form-section-title">{t('pricelists.pricesOf', { name: (lists ?? []).find((l) => l.id === selected)?.name ?? '' })}</h2>
          {canManage && (
          <>
          <div className="item-row2">
            <Field label={t('pricelists.item')}>
              <Select
                value={priceItemId}
                onChange={(value) => setPriceItemId(value)}
                options={[
                  { value: '', label: t('item.itemNone') },
                  ...items.map((i) => ({ value: i.id, label: i.name })),
                ]}
                ariaLabel={t('pricelists.item')}
              />
            </Field>
            <Field label={t('item.field.sales_price')}>
              <input
                className="field item-num"
                inputMode="decimal"
                placeholder="0.00"
                value={priceAmount}
                onChange={(e) => setPriceAmount(e.target.value)}
              />
            </Field>
          </div>
          <Field label={t('pricelists.field.valid_from')}>
            {/*
              A real date picker (D15/C1): the engine takes the bare ISO day and refuses anything else
              rather than coercing it, so the browser's own picker is both the correct input and the
              one that renders in the operator's locale for free.
            */}
            <DateField draft value={validFrom || null} onChange={(iso) => setValidFrom(iso ?? '')} />
          </Field>
          <div className="item-row2">
            <Field label={t('pricelists.field.valid_to')}>
              <DateField draft value={validTo || null} onChange={(iso) => setValidTo(iso ?? '')} />
            </Field>
            <Field label={t('pricelists.field.min_qty')}>
              <input className="field item-num" inputMode="decimal" value={minQty} onChange={(e) => setMinQty(e.target.value)} />
            </Field>
          </div>
          <div className="pricelists-action form-actions">
            <button
              type="button"
              className="btn btn--secondary"
              disabled={addPriceBlocked !== null}
              aria-describedby={addPriceBlocked !== null ? `${noteId}-price` : undefined}
              onClick={() => void addPrice()}
            >
              {t('pricelists.action.setPrice')}
            </button>
            {addPriceBlocked !== null && (
              <IconButton
                icon="info"
                small
                context={<span id={`${noteId}-price`}>{addPriceBlocked}</span>}
              />
            )}
          </div>
          </>
          )}

          {prices === null && error !== null ? null : prices !== null && prices.length === 0 ? (
            <p className="field-hint">{t('pricelists.emptyPrices')}</p>
          ) : (
            <DataTable
              list={pricesTable}
              loading={prices === null}
              caption={t('pricelists.prices')}
              {...(canManage
                ? {
                    rowActionsLabel: (p: PriceRow) => t('pricelists.rowActions', { name: itemName.get(p.itemId) ?? p.itemId }),
                    rowActions: (p: PriceRow) => [
                      ...(rowStatus(p) === 'pending' || rowStatus(p) === 'closeRequested'
                        ? [
                            { key: 'accept', label: t('pricelists.action.accept'), onSelect: () => void decide(p, 'accept'), disabled: !canApprove },
                            { key: 'reject', label: t('pricelists.action.reject'), onSelect: () => void decide(p, 'reject'), disabled: !canApprove },
                          ]
                        : []),
                      {
                        key: 'unset',
                        label: t('pricelists.action.unsetPrice'),
                        onSelect: () => setPending({ kind: 'price', row: p, name: itemName.get(p.itemId) ?? p.itemId }),
                        danger: true,
                      },
                    ],
                  }
                : {})}
            />
          )}
        </div>
      )}

      <div className="pricelists-resolve form-stack">
        <h2 className="form-section-title">{t('pricelists.resolve')}</h2>
        <div className="item-row2">
          <Field label={t('pricelists.item')}>
            <Select
              value={resolveItemId}
              onChange={(value) => setResolveItemId(value)}
              options={[
                { value: '', label: t('item.itemNone') },
                ...items.map((i) => ({ value: i.id, label: i.name })),
              ]}
              ariaLabel={t('pricelists.item')}
            />
          </Field>
          <Field label={t('pricelists.scope.contact')}>
            {contactsReadable ? (
              <Select
                value={resolveContactId}
                onChange={(value) => setResolveContactId(value)}
                // No contact at all IS a legitimate question: it resolves the base tier.
                options={[
                  { value: '', label: t('pricelists.contactNone') },
                  ...contacts.map((c) => ({ value: c.id, label: c.name })),
                ]}
                ariaLabel={t('pricelists.scope.contact')}
              />
            ) : (
              <input
                className="field"
                value={resolveContactId}
                onChange={(e) => setResolveContactId(e.target.value)}
              />
            )}
          </Field>
        </div>
        <div className="pricelists-action form-actions">
          <button
            type="button"
            className="btn btn--secondary"
            disabled={previewBlocked !== null}
            aria-describedby={previewBlocked !== null ? `${noteId}-resolve` : undefined}
            onClick={() => void preview()}
          >
            {t('pricelists.action.resolve')}
          </button>
          {previewBlocked !== null && (
            <IconButton
              icon="info"
              small
              context={<span id={`${noteId}-resolve`}>{previewBlocked}</span>}
            />
          )}
        </div>
        {resolveResult !== null && (
          <p className="pricelists-result">
            <span className="item-price item-num t-money">{formatMoney(resolveResult.priceMinor, resolveResult.currency ?? baseCurrency)}</span>
            {/*
              `tStrict`, not `t` (D17): the key is assembled from a value the ENGINE chose, so a future
              precedence tier would otherwise leak a raw `pricelists.source.<x>` dot-path onto the
              screen. A dev white-screen on an unknown source is the cheaper failure.
            */}
            <span className="item-tag">{tStrict(`pricelists.source.${resolveResult.source}`)}</span>
          </p>
        )}
      </div>

      {pending !== null && pending.kind === 'list' && (
        <ConfirmDialog
          message={t('pricelists.confirmDelete', { name: pending.list.name })}
          confirmLabel={t('pricelists.confirmDeleteConfirm')}
          cancelLabel={t('item.cancel')}
          onConfirm={() => void removeList(pending.list)}
          onCancel={() => setPending(null)}
        />
      )}

      {pending !== null && pending.kind === 'price' && (
        <ConfirmDialog
          message={unsetMessage(pending.row, pending.name)}
          confirmLabel={t('pricelists.confirmUnsetConfirm')}
          cancelLabel={t('item.cancel')}
          onConfirm={() => void removePrice(pending.row)}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}

/**
 * The bespoke `scope_taken` sentence, naming the list that is already there.
 *
 * The engine answers `scope_taken` with the EXISTING `priceListId` precisely so the caller can point at
 * it, and the remediation that added the refusal left the surface saying nothing about which list to
 * edit instead. Falls back to the generic mapped message when the id names a list this tab has not
 * loaded, which is the case right after another session created it.
 */
/** D00 G1: a quantity typed in whole or decimal units, in thousandths; null when it is not a positive number. */
function minQtyMilli(text: string): number | null {
  const v = Number(text.trim().replace(',', '.'));
  if (text.trim() === '' || !Number.isFinite(v) || v <= 0) return null;
  const milli = Math.round(v * 1000);
  return Math.abs(milli - v * 1000) < 1e-6 ? milli : null;
}

/** D00 G1: which waiting state a row shows, or null for a row of today. */
function rowStatus(p: PriceRow): 'pending' | 'rejected' | 'closeRequested' | null {
  if (p.status === 'pending') return 'pending';
  if (p.status === 'rejected') return 'rejected';
  if (p.closeRequested === true) return 'closeRequested';
  return null;
}

function scopeTakenMessage(
  err: Err,
  lists: PriceList[],
  t: (key: string, params?: Record<string, string | number>) => string,
): string | undefined {
  if (err.error !== 'scope_taken') return undefined;
  const existing = lists.find((l) => l.id === err.priceListId);
  return existing === undefined ? undefined : t('pricelists.error.scope_taken_named', { name: existing.name });
}
