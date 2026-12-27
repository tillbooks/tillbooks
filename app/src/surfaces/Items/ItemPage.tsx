/**
 * The item page (D228 point 8, the owner's pick "Artikelseite", `items.record_open = page`): `/items/:itemId`, and
 * `/items/new` (with `?variantOf=<id>` for a variant). It loads the record and what surrounds it, then draws
 * `ItemEditor` as a page: the crumb (back to the list, the category, previous and next in the list's own order,
 * the record menu), the head, the form card left and the side column right (Lager, Zahlen, Verlauf).
 *
 * Read-only blocks are composed here: Zahlen from `item_sales_summary` for the person's period
 * (`items.stats_period`), Lager from `stock_on_hand`, Varianten from the catalog, Eigene Felder from
 * `list_field_values`, Verlauf from `item_history`. Writes are the existing item verbs; nothing here posts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useI18n, useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Tooltip } from '../../components/Tooltip';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { useCan, CAP } from '../../lib/capabilities';
import { itemHref } from '../../lib/addresses';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import { ItemEditor } from './ItemEditor';
import { ItemHistory } from './ItemHistory'; // D00 US-D00.25: who changed what, and one value back
// D00 S4a: the Set group (components of a set).
import { SetComponents, type SetComponentRow } from './SetComponents';
import { ItemSuppliers } from '../Purchasing/supplier/ItemSuppliers';
import { ItemMarginScheme } from '../Purchasing/ItemMarginScheme'; // D236 ek-ch-margin (area 06's block)
import { useLookAgain } from './useLookAgain';
import { ItemSites } from './ItemSites'; // D00 G3 (US-D00.44): the Lager block, drawn only with items.site_records on
import { ItemWorkspace } from './page/ItemWorkspace';
import { PageAgent } from '../../app/agent/AgentButton';
import { milliToQtyInput, walkFrom, type Account, type Category, type Item, type VatCode } from './model';

/** One currency's figures of `item_sales_summary` (the parts this page reads). */
interface CurrencyFigure {
  currency: string;
  netMinor: number;
  marginMinor?: number | null;
  uncostedLines?: number;
  marginBp: number | null;
}
interface SalesFigure {
  itemId: string;
  quantityMilli: number;
  byCurrency: CurrencyFigure[];
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** `bp` basis points as a one-decimal percentage ("38.4%"). */
export function bpPct(bp: number): string {
  return `${(Math.round(bp / 10) / 10).toFixed(1)}%`;
}

export function ItemPage() {
  const workspaceId = useWorkspaceId();
  const t = useT();
  if (workspaceId === null) return <NoWorkspaceState body={t('item.noWorkspaceHint')} />;
  return <ItemPageBy workspaceId={workspaceId} />;
}

/** D324: the workspace, or the form of D228 for whoever chose it (`items.page_layout`; the company sets the start). */
function ItemPageBy({ workspaceId }: { workspaceId: string }) {
  const [layout] = usePref<string>('items.page_layout');
  return layout === 'classic' ? <ItemPageIn workspaceId={workspaceId} /> : <ItemWorkspace workspaceId={workspaceId} />;
}

function ItemPageIn({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  const params = useParams();
  const [search] = useSearchParams();
  const itemId = params.itemId ?? 'new';
  const isNew = itemId === 'new';
  const variantOfId = search.get('variantOf');
  const canManage = useCan(CAP.manageMasterData);
  const [sort] = usePref<string>('items.list_sort');
  const [period] = usePref<string>('items.stats_period');

  const [items, setItems] = useState<Item[] | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [vatCodes, setVatCodes] = useState<VatCode[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  // Empty until the engine has said it, never a guess: the cost of an item stands in it.
  const [baseCurrency, setBaseCurrency] = useState('');
  const [figures, setFigures] = useState<SalesFigure | null | undefined>(undefined);
  // A24: the figures need read_sales next to read_master_data; cost and margin need the books right too.
  const [figuresDenied, setFiguresDenied] = useState(false);
  const [costsVisible, setCostsVisible] = useState(true);
  const [onHand, setOnHand] = useState<{ locationName: string; onHand: number }[] | null>(null);
  const [fieldValues, setFieldValues] = useState<{ key: string; labelI18n: Record<string, string>; value: unknown }[]>([]);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);
  const [rowError, setRowError] = useState<Err | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // D00 S4a: the record's components (`get_item`), and "Als Set führen" on an item that has none yet.
  const [components, setComponents] = useState<SetComponentRow[]>([]);
  const [asSet, setAsSet] = useState(false);
  // D00 US-D00.25: a value put back reloads the form, which keeps the rest of the unsaved typing.
  const [unsaved, setUnsaved] = useState<string[]>([]);
  const putBack = useRef<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    const [itemsResp, accountsResp, vatResp, profileResp, categoriesResp] = await Promise.all([
      client.call('list_items', { workspaceId, includeArchived: true, sort }),
      client.call('list_accounts', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
      client.call('get_company_profile', { workspaceId }),
      client.call('item_categories_list', { workspaceId }),
    ]);
    if (isErr(itemsResp.body)) {
      if (itemsResp.body.error === 'permission_denied' || itemsResp.status === 403) setDenied(true);
      else setError(itemsResp.body);
      return;
    }
    setItems(asArray<Item>(itemsResp.body.items));
    setAccounts(isErr(accountsResp.body) ? [] : asArray<Account>(accountsResp.body.accounts));
    setVatCodes(isErr(vatResp.body) ? [] : asArray<VatCode>(vatResp.body.taxCodes));
    setCategories(isErr(categoriesResp.body) ? [] : asArray<Category>(categoriesResp.body.categories));
    if (!isErr(profileResp.body)) {
      const base = (profileResp.body.profile as { baseCurrency?: string | null } | undefined)?.baseCurrency ?? null;
      if (base !== null && base !== '') setBaseCurrency(base);
    }
  }, [client, workspaceId, sort]);

  useEffect(() => {
    void load();
  }, [load]);

  const item = useMemo(() => (isNew || items === null ? undefined : items.find((i) => i.id === itemId)), [items, itemId, isNew]);
  const looking = useLookAgain(itemId, items === null || isNew ? null : item !== undefined, load);
  const variantOf = useMemo(() => (variantOfId === null || items === null ? undefined : items.find((i) => i.id === variantOfId)), [items, variantOfId]);

  // The side blocks' reads, per record.
  useEffect(() => {
    if (item === undefined) return;
    let live = true;
    setFigures(undefined);
    void client.call('item_sales_summary', { workspaceId, itemId: item.id, period }).then(({ body }) => {
      if (!live) return;
      setFiguresDenied(isErr(body) && body.error === 'permission_denied');
      if (!isErr(body)) setCostsVisible(body.costsVisible !== false);
      setFigures(isErr(body) ? null : (asArray<SalesFigure>(body.items)[0] ?? null));
    });
    if (item.trackStock === true) {
      void client.call('stock_on_hand', { workspaceId, itemId: item.id }).then(({ body }) => {
        if (live) setOnHand(isErr(body) ? null : asArray<{ locationName: string; onHand: number }>(body.rows));
      });
    } else setOnHand(null);
    void client.call('list_field_values', { workspaceId, entityKind: 'item', entityId: item.id }).then(({ body }) => {
      if (live) setFieldValues(isErr(body) ? [] : asArray(body.values));
    });
    void client.call('get_item', { workspaceId, itemId: item.id }).then(({ body }) => {
      if (live) setComponents(isErr(body) ? [] : asArray<SetComponentRow>(body.components));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, item, period]);

  const [pageWalk] = usePref<string>('items.page_walk');

  if (denied) return <PermissionDenied />;
  // A reload that fails keeps the page, and with it what was typed.
  if (error !== null && (items === null || (!isNew && item === undefined))) return <ErrorBanner error={error} onRetry={() => void load()} context="read" />;
  if (items === null || looking) return <Skeleton rows={6} labelKey="item.loading" />;
  if (!isNew && item === undefined) return <ErrorBanner message={t('item.error.not_found')} context="read" />;

  const ordered = walkFrom(pageWalk, workspaceId, item?.id, items);
  const at = item === undefined ? -1 : ordered.findIndex((i) => i.id === item.id);
  const prev = at > 0 ? ordered[at - 1] : undefined;
  const next = at >= 0 && at < ordered.length - 1 ? ordered[at + 1] : undefined;
  const categoryName = (id: string | null | undefined) => categories.find((c) => c.id === id)?.name;

  async function act(action: string, input: Record<string, unknown>) {
    setRowError(null);
    const resp = await client.call(action, { workspaceId, ...input });
    if (isErr(resp.body)) {
      setRowError(resp.body);
      return false;
    }
    void load();
    return true;
  }

  const record = item;
  const menu =
    record === undefined || !canManage
      ? null
      : [
          ...(record.archived === true
            ? [{ key: 'unarchive', label: t('item.unarchive'), onSelect: () => void act('unarchive_item', { itemId: record.id }) }]
            : [
                ...((record.variantOfId ?? null) === null
                  ? [{ key: 'variant', label: t('item.action.create_variant'), onSelect: () => navigate(`/items/new?variantOf=${record.id}`) }]
                  : []),
                record.status === 'draft'
                  ? { key: 'activate', label: t('item.action.activate'), onSelect: () => void act('update_item', { itemId: record.id, patch: { status: 'active' } }) }
                  : { key: 'draft', label: t('item.action.to_draft'), onSelect: () => void act('update_item', { itemId: record.id, patch: { status: 'draft' } }) },
                ...(components.length === 0 && !asSet && record.trackStock !== true && (record.variantOfId ?? null) === null
                  ? [{ key: 'as_set', label: t('item.set.asSet'), onSelect: () => setAsSet(true) }]
                  : []),
                { key: 'archive', label: t('item.archive'), onSelect: () => void act('archive_item', { itemId: record.id }) },
              ]),
          { key: 'delete', label: t('item.delete'), onSelect: () => setConfirmDelete(true), danger: true },
        ];

  const step = (target: Item | undefined, which: 'prev' | 'next') => {
    const words = which === 'prev' ? t('item.page.previous') : t('item.page.next');
    return (
      <Tooltip content={target === undefined ? words : `${words}: ${target.name}`}>
        <button
          type="button"
          className={`btn btn--ghost btn--sm item-step item-step--${which}`}
          aria-label={words}
          disabled={target === undefined}
          onClick={() => target !== undefined && navigate(itemHref(target.id))}
        >
          {which === 'prev' ? '‹' : '›'}
        </button>
      </Tooltip>
    );
  };

  const cat = categoryName((record ?? variantOf)?.categoryId);
  const crumb = (
    <nav className="item-crumb" aria-label={t('item.page.crumb')}>
      <Link to="/items" className="item-crumb__back">
        {t('item.title')}
      </Link>
      {cat !== undefined && (
        <>
          <span aria-hidden="true">›</span>
          <span className="item-crumb__cat">{cat}</span>
        </>
      )}
      <span className="item-crumb__space" />
      <SurfaceHelp surface="ItemPage" />
      {!isNew && step(prev, 'prev')}
      {!isNew && step(next, 'next')}
      {menu !== null && <OverflowMenu label={t('item.rowActions', { name: record?.name ?? '' })} items={menu} />}
      <PageAgent page={t('item.title')} record={isNew ? null : record?.name ?? null} />
    </nav>
  );

  const variants = record === undefined ? [] : items.filter((i) => i.variantOfId === record.id);
  const presence = [
    ...(variants.length > 0 || (record?.variantOfId ?? null) !== null ? ['variants'] : []),
    ...(fieldValues.length > 0 ? ['custom_fields'] : []),
    ...(components.length > 0 || asSet ? ['set'] : []),
  ];
  const fig = figures === undefined || figures === null ? null : figures;
  const money = fig?.byCurrency.find((c) => c.currency === baseCurrency) ?? fig?.byCurrency[0];
  const unitWord = record?.unit !== undefined && record?.unit !== null && record.unit !== '' ? t(`item.unit.${record.unit}`) : '';

  const side = {
    figures: figuresDenied ? (
      <IconButton icon="info" small name={t('item.figures.deniedName')} context={t('item.figures.denied')} />
    ) : figures === undefined ? null : (
        <dl className="item-figs" data-testid="item-figures">
          <div className="item-fig">
            <dt>{t('item.figures.quantity')}</dt>
            <dd>{fig === null ? <Tooltip content={t('item.figures.none')}><span>-</span></Tooltip> : `${milliToQtyInput(fig.quantityMilli)} ${unitWord}`.trim()}</dd>
          </div>
          <div className="item-fig">
            <dt>{t('item.figures.turnover')}</dt>
            <dd>{money === undefined ? <Tooltip content={t('item.figures.none')}><span>-</span></Tooltip> : formatMoney(money.netMinor, money.currency)}</dd>
          </div>
          <div className="item-fig">
            <dt>{t('item.figures.margin')}</dt>
            <dd>
              {money !== undefined && money.marginBp === null && typeof money.marginMinor === 'number' && money.uncostedLines === 0 ? (
                // More was credited than sold: the margin is known, a share of that turnover would say nothing. With a line without a cost it is not known.
                formatMoney(money.marginMinor, money.currency)
              ) : money?.marginBp === null || money?.marginBp === undefined ? (
                <Tooltip content={costsVisible ? t('item.figures.marginUnknown') : t('item.figures.marginDenied')}>
                  <span>-</span>
                </Tooltip>
              ) : (
                bpPct(money.marginBp)
              )}
            </dd>
          </div>
        </dl>
      ),
    history:
      record === undefined ? null : (
        <ItemHistory
          workspaceId={workspaceId}
          item={record}
          items={items}
          accounts={accounts}
          categories={categories}
          canManage={canManage}
          unsaved={unsaved}
          onRestored={(letGo) => {
            putBack.current = letGo;
            void load();
          }}
          onError={setRowError}
        />
      ),
    stock:
      onHand === null ? null : (
        <ul className="item-stock" data-testid="item-onhand">
          {onHand.map((r) => (
            <li key={r.locationName}>
              <span>{r.locationName}</span>
              <span className="item-num">{String(r.onHand)}</span>
            </li>
          ))}
        </ul>
      ),
    options:
      variants.length === 0 ? null : (
        <ul className="item-variants">
          {variants.map((v) => (
            <li key={v.id}>
              <Link to={itemHref(v.id)}>{v.name}</Link>
              {v.sku !== undefined && v.sku !== null && <span className="item-sku">{v.sku}</span>}
              <span className="item-num">{formatMoney(v.defaultUnitPriceMinor, v.currency ?? baseCurrency)}</span>
            </li>
          ))}
        </ul>
      ),
    set_components:
      record === undefined || (components.length === 0 && !asSet) ? null : (
        <SetComponents
          workspaceId={workspaceId}
          itemId={record.id}
          items={items.filter((i) => i.archived !== true)}
          components={components}
          canManage={canManage}
          onSaved={(saved) => {
            setComponents(saved);
            if (saved.length === 0) setAsSet(false);
          }}
        />
      ),
    custom_fields:
      fieldValues.length === 0 ? null : (
        <dl className="item-custom">
          {fieldValues.map((f) => (
            <div key={f.key}>
              <dt>{f.labelI18n[locale] ?? f.labelI18n['de-CH'] ?? f.key}</dt>
              <dd>{typeof f.value === 'string' || typeof f.value === 'number' ? String(f.value) : JSON.stringify(f.value)}</dd>
            </div>
          ))}
        </dl>
      ),
  };

  return (
    <div className="items items--page">
      {error !== null && <ErrorBanner error={error} onRetry={() => void load()} context="read" />}
      {rowError !== null && <ErrorBanner error={rowError} />}
      {!canManage && record !== undefined ? (
        <ReadOnlyRecord item={record} crumb={crumb} />
      ) : (
        <ItemEditor
          key={record?.id ?? `new-${variantOfId ?? ''}`}
          presentation="page"
          mode={isNew ? 'create' : 'edit'}
          workspaceId={workspaceId}
          accounts={accounts}
          vatCodes={vatCodes}
          categories={categories}
          item={record}
          variantOf={variantOf}
          baseCurrency={baseCurrency}
          crumb={crumb}
          side={side}
          presence={presence}
          onUnsaved={setUnsaved}
          putBack={putBack}
          onClose={() => navigate('/items')}
          onSaved={(saved) => {
            // Stored, loaded, opened: the page never opens a record its list does not hold.
            void load().then(() => {
              if (isNew && saved !== undefined) navigate(itemHref(saved.id), { replace: true });
            });
          }}
        />
      )}
      {record !== undefined && <ItemSuppliers workspaceId={workspaceId} itemId={record.id} />}
      {record !== undefined && <ItemMarginScheme workspaceId={workspaceId} itemId={record.id} />}
      {record !== undefined && <ItemSites workspaceId={workspaceId} itemId={record.id} />}
      {confirmDelete && record !== undefined && (
        <ConfirmDialog
          message={t('item.confirmDelete', { name: record.name })}
          confirmLabel={t('item.confirmDeleteConfirm')}
          cancelLabel={t('item.cancel')}
          onConfirm={() => {
            setConfirmDelete(false);
            void act('delete_item', { itemId: record.id, idempotencyKey: `del-${record.id}` }).then((done) => {
              if (done) navigate('/items');
            });
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
}

/** Without `manage_master_data` the page reads: the facts, no field, no save bar, no menu (A24 padlock). */
function ReadOnlyRecord({ item, crumb }: { item: Item; crumb: ReactNode }) {
  const t = useT();
  return (
    <div className="item-page" data-testid="item-page">
      {crumb}
      <div className="item-head">
        <div className="item-head__title">
          <h1 className="item-head__name">{item.name}</h1>
        </div>
        <dl className="item-readonly">
          {item.sku !== undefined && item.sku !== null && (
            <div>
              <dt>{t('item.field.sku')}</dt>
              <dd>{item.sku}</dd>
            </div>
          )}
          <div>
            <dt>{t('item.field.sales_price')}</dt>
            <dd>{formatMoney(item.defaultUnitPriceMinor, item.currency ?? '')}</dd>
          </div>
          {item.description !== undefined && item.description !== null && (
            <div>
              <dt>{t('item.field.description')}</dt>
              <dd>{item.description}</dd>
            </div>
          )}
        </dl>
      </div>
    </div>
  );
}
