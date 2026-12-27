/**
 * THE PAGE OF ONE ITEM (D324, slice P2): its head on one line, nine tabs, and the first page «Artikel»: the card with the master data,
 * changed in place, over the boxes a person arranges. Everything is stored at once and taken back with one click (S23, S24).
 * What each control does and which verb gives each figure stands in `docs/ux/artikel-seite-frame.md`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { NavIcon } from '../../../app/nav-icons';
import { IconButton } from '../../../components/IconButton';
import { HashGlyph, VOCABULARY } from '../../../components/icons';
import { OverflowMenu, type OverflowMenuItem } from '../../../components/OverflowMenu';
import { PageViewMenu } from '../../../components/PageViewMenu';
import { ErrorBanner, PermissionDenied, Skeleton } from '../../../components/states';
import { LockGlyph } from '../../../components/states/glyphs';
import { Tooltip } from '../../../components/Tooltip';
import { SurfaceHeader } from '../../../components/SurfaceHeader';
import { SurfaceHelp } from '../../../components/SurfaceHelp';
import { tabsOf } from '../../../components/workspace/arrangement';
import { BoxBoard, type BoxRoom, type BoxSpec } from '../../../components/workspace/BoxBoard';
import { DockedPanel, usePanel, Workspace } from '../../../components/workspace/DockedPanel';
import { FieldDrawer, FieldFlying, useFieldHand } from '../../../components/workspace/fields';
import { useWorkspace } from '../../../components/workspace/useWorkspace';
import { ViewsMenu } from '../../../components/workspace/ViewsMenu';
import { WorkspaceTabs } from '../../../components/workspace/WorkspaceTabs';
import { useI18n } from '../../../i18n';
import { itemHref } from '../../../lib/addresses';
import { CAP, useCan } from '../../../lib/capabilities';
import type { Err } from '../../../lib/client';
import { usePref } from '../../../lib/prefs';
import { ConfirmDialog } from '../../Accounts/ConfirmDialog';
import { FormHide, hideableGroups, useHiddenGroups } from '../FormHide';
import { inOrder, walkFrom } from '../model';
import { ItemAgent } from './agent/useItemAgent';
import { CostFacts, PriceFacts, SalesFacts, StockFacts, SupplierFacts, MainSupplier, type FactsProps } from './boxes';
import { PAGE, TAB_IDS, type TabId } from './catalogue';
import { CHANGES_OF, ItemChanges } from './changes/ItemChanges';
import type { Desk } from './desk';
import type { Refusal } from './InPlace';
import { FiguresRoom } from './figures/FiguresRoom';
import { fieldLabel, seen } from './FieldValue';
import { fieldsOf, formRules, missing } from './formRules';
import { GoTo } from './GoTo';
import { GROUPS, type FieldRoom, type ItemField, type ItemPatch } from './itemFields';
import { useCosts } from './parts/useCosts';
import { Done } from './parts/Done';
import { ItemRoom, useItemRoom } from './parts/ItemRoom';
import { RecordHead } from './RecordHead';
import { TabContent } from './tabs';
import { useItemFacts } from './useItemFacts';
import { useItemRecord, type Look } from './useItemRecord';
import './page.css';

const Trend = VOCABULARY.trend.glyph;

const BOX_ICON: Record<string, ReactNode> = {
  lager: <NavIcon name="inventory" size={16} />,
  planung: <Trend size={16} />,
  einkauf: <NavIcon name="purchasing" size={16} />,
  preise: <NavIcon name="items" size={16} />,
  verkauf: <NavIcon name="sales" size={16} />,
  kosten: <HashGlyph size={16} />,
};

/** One room for the item that is open; the page stays while another one is opened in it. */
export function ItemWorkspace({ workspaceId }: { workspaceId: string }) {
  return (
    <ItemRoom id={useParams().itemId ?? 'new'}>
      <Page workspaceId={workspaceId} />
    </ItemRoom>
  );
}

function Page({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const params = useParams();
  const [search, setSearch] = useSearchParams();
  const itemId = params.itemId ?? 'new';
  const variantOfId = search.get('variantOf');
  const canEdit = useCan(CAP.manageMasterData);
  const { see, error: noRights, reload: askRights } = useCosts();
  /** Whether this person may see costs is known, or cannot be known: until then a box that would change its rows waits. */
  const answered = see !== 'wait' || noRights !== null;
  const record = useItemRecord(workspaceId, itemId, variantOfId);
  const w = useWorkspace('items.page_arrangement', PAGE);
  const panel = usePanel();
  const hand = useFieldHand({ onPlace: w.placeField, onOff: (id) => w.pin(id, false) });
  const [marginView] = usePref<string>('items.margin_view');
  const [pageWalk] = usePref<string>('items.page_walk');
  const { mine } = useHiddenGroups();
  const [gone, setGone] = useState(false);
  const [asking, setAsking] = useState(false);
  const [asSet, setAsSet] = useState(false);
  const { item, book, isNew } = record;
  const facts = useItemFacts(workspaceId, item, record.components, see === 'yes');
  const inSet = record.components ?? [];
  const { desk: atDesk, page } = useItemRoom();
  /** The item whose page is open; null once the person went elsewhere. */
  const openNow = useRef<{ id: string } | null>(null);
  useEffect(() => {
    openNow.current = { id: itemId };
    return () => {
      openNow.current = null;
    };
  }, [itemId, variantOfId]);

  // Another record: its own steps to undo, its own questions. A new one that just got its number stays the same record.
  const seat = useRef({ id: itemId, n: 0, made: '' });
  if (seat.current.id !== itemId) seat.current = { id: itemId, n: seat.current.made === itemId ? seat.current.n : seat.current.n + 1, made: '' };
  const { forget } = w;
  const n = seat.current.n;
  useEffect(() => {
    setAsSet(false);
    setAsking(false);
    forget();
  }, [n, forget]);

  const rules = useMemo(() => formRules(book?.form ?? null, mine), [book?.form, mine]);
  const order = useMemo(() => inOrder(book?.items ?? []), [book?.items]);
  const asked = search.get('tab');
  const address = (id: string, tab: string) => itemHref(id, tab === 'artikel' ? undefined : tab);

  const openTab = useCallback(
    (id: string) =>
      setSearch(
        (was) => {
          const next = new URLSearchParams(was);
          if (id === 'artikel') next.delete('tab');
          else next.set('tab', id);
          return next;
        },
        { replace: true },
      ),
    [setSearch],
  );

  if (record.at === 'denied' || (isNew && !canEdit)) return <PermissionDenied />;
  if (record.at === 'error') return <ErrorBanner error={record.error!} onRetry={record.reload} context="read" />;
  if (record.at === 'wait') return <Skeleton rows={6} labelKey="item.loading" />;
  if (record.at === 'missing' || item === null || book === null) return (
    <div ref={page} tabIndex={-1} className="ipage-panel">
      <ErrorBanner message={t('item.error.not_found')} context="read" />
      <Done />
    </div>
  );

  const parent = book.items.find((i) => i.id === item.variantOfId);
  const room: FieldRoom = { t, item, ...(parent === undefined ? {} : { parent }), baseCurrency: book.baseCurrency, categories: book.categories, vatCodes: book.vatCodes, accounts: book.accounts, ...facts, unsure: { ...facts.unsure, ...book.unsure }, marginView: marginView ?? 'margin', seesCosts: see === 'yes' };
  const fields = fieldsOf(room, rules);
  const kept = item.stockType === 'stocked';
  const there: Record<TabId, boolean> = {
    artikel: true,
    lager: item.kind !== 'service' && !rules.hides('stock'),
    planung: kept && !rules.hides('stock'),
    einkauf: !rules.hides('purchase'),
    preise: true,
    verkauf: true,
    kosten: see !== 'no' && !rules.hides('purchase'),
    einheiten: !isNew && facts.units !== null,
    stammdaten: true,
  };
  const tabs = TAB_IDS.filter((id) => there[id]).map((id) => ({ id, label: t(`itemPage.tab.${id}`) }));
  const { shown } = tabsOf(w.now.tabs, { tabs: tabs.map((x) => x.id), fixedTab: 'artikel' });
  const tab = (asked !== null && shown.includes(asked) ? asked : 'artikel') as TabId;
  const door = (id: TabId) => (id === tab || !shown.includes(id) ? null : () => openTab(id));

  /** Said at this item, also when another one is open by then. */
  const whyNot = (e: Err | null): Refusal | null =>
    e === null ? null : { why: record.why(e), ...(e.error === 'value_changed' ? { stands: (now: string) => t('itemPage.stands', { now: now === '' ? '–' : now.length > 40 ? `${now.slice(0, 40).trimEnd()}…` : now.length > 24 ? now : now.replaceAll(' ', '\u00a0') }) } : {}) };
  const refusedAt = (what: string, why: string) => atDesk.tell({ text: `${what}: ${why}`, bad: true });
  const store = async (field: ItemField, patch: ItemPatch, seen: Look): Promise<Refusal | null> => {
    const gaps = missing(room, rules, patch);
    if (!isNew && gaps.some((g) => g.id === field.id)) return { why: t('itemPage.required') };
    if (!isNew && patch.status === 'active' && item.status !== 'active' && gaps.length > 0) return { why: t('itemPage.gaps', { fields: gaps.map((g) => fieldLabel(t, g.id)).join(', ') }) };
    if (isNew) {
      const here = openNow.current;
      // What the form requires and nobody has filled yet keeps a new item a draft.
      const { refused, made } = await record.store(patch.name !== undefined && gaps.length > 0 ? { ...patch, status: 'draft' } : patch, seen);
      // Whoever went on to something else stays there.
      if (made !== undefined && here !== null && openNow.current === here) {
        seat.current.made = made.id;
        navigate(address(made.id, tab), { replace: true });
        w.say(t('itemPage.madeDraft', { status: t(`itemPage.status.${made.status ?? 'active'}`) }));
      }
      return whyNot(refused);
    }
    return undoable(t('itemPage.changed', { what: fieldLabel(t, field.id) }), async () => {
      const { refused, back } = await record.store(patch, seen);
      return { refused: whyNot(refused), back: back ?? (async () => null) };
    });
  };
  /** Does it, with its way back beside it. Answers why it was refused, or null. */
  const undoable = async (words: string, go: () => Promise<{ refused: Refusal | null; back: () => Promise<string | null> }>): Promise<Refusal | null> => {
    const going = go();
    const drop = w.did(words, async () => {
      // Asked for before it is stored, it waits: there is nothing to take back until then.
      const { refused: never, back } = await going;
      const refused = never === null ? await back() : null;
      if (refused !== null) refusedAt(`${words}, ${t('itemLager.undo')}`, refused);
      return refused === null;
    });
    const { refused } = await going;
    if (refused !== null) drop();
    return refused;
  };
  const status = fields.find((f) => f.id === 'base.draft');
  const act = async (what: 'archive' | 'restore', words: string) => {
    const back = what === 'archive' ? 'restore' : 'archive';
    const refused = await undoable(words, async () => {
      const no = await record.act(what, item.id);
      return { refused: no === null ? null : { why: no }, back: () => record.act(back, item.id) };
    });
    if (refused !== null) refusedAt(t(what === 'archive' ? 'item.archive' : 'item.unarchive'), refused.why);
  };
  const remove = async () => {
    const refused = await record.act('delete', item.id, () => {
      if (openNow.current?.id === item.id) navigate('/items');
    });
    if (refused !== null) refusedAt(t('item.delete'), refused);
  };
  const turn = async (to: 'active' | 'draft') => {
    if (status === undefined) return;
    const refused = await store(status, { status: to }, record.look());
    if (refused !== null) refusedAt(t(to === 'active' ? 'item.action.activate' : 'item.action.to_draft'), refused.why);
  };

  // One panel at a time: `history` is the item's, `history:<field>` one field's.
  const HISTORY = 'history';
  const changesOf = panel.id?.startsWith(`${HISTORY}:`) === true ? panel.id.slice(HISTORY.length + 1) : null;
  const history: OverflowMenuItem[] = isNew || rules.hides('history') ? [] : [{ key: 'history', label: t('itemPage.changes'), onSelect: () => panel.open(HISTORY) }];
  const menu: OverflowMenuItem[] = !canEdit ? history : [
    ...(item.archived === true
      ? [{ key: 'unarchive', label: t('item.unarchive'), onSelect: () => void act('restore', t('itemPage.restored')) }]
      : [
          ...((item.variantOfId ?? null) === null ? [{ key: 'variant', label: t('item.action.create_variant'), onSelect: () => navigate(`/items/new?variantOf=${item.id}`) }] : []),
          item.status === 'draft' ? { key: 'activate', label: t('item.action.activate'), onSelect: () => void turn('active') } : { key: 'draft', label: t('item.action.to_draft'), onSelect: () => void turn('draft') },
          ...(record.components !== null && inSet.length === 0 && !asSet && item.trackStock !== true && (item.variantOfId ?? null) === null && !rules.hides('set_components')
            ? [
                {
                  key: 'as_set',
                  label: t('item.set.asSet'),
                  onSelect: () => {
                    setAsSet(true);
                    openTab('stammdaten');
                  },
                },
              ]
            : []),
          { key: 'archive', label: t('item.archive'), onSelect: () => void act('archive', t('item.archived')) },
        ]),
    ...history,
    { key: 'delete', label: t('item.delete'), onSelect: () => setAsking(true), danger: true },
  ];

  const desk: Desk = { workspaceId, room, item, isNew, seat: n, canEdit, costs: see, fields, store, look: record.look, door, pinned: (id) => w.now.fields.includes(id), pin: w.pin, changes: (id) => (isNew || rules.hides('history') || CHANGES_OF[id] === undefined ? null : () => panel.toggle(`${HISTORY}:${id}`)), changesOf, say: (text) => w.say(text), refused: refusedAt };
  const given: FactsProps = { workspaceId, item, baseCurrency: book.baseCurrency, seesCosts: see === 'yes', figures: facts.figures };
  const draw: Record<string, ((at: BoxRoom) => ReactNode) | undefined> = {
    ...(kept && there.lager ? { lager: ({ level }: BoxRoom) => <StockFacts {...given} level={level} /> } : {}),
    ...(there.einkauf && item.isPurchased !== false && see === 'yes' ? { einkauf: () => <SupplierFacts {...given} /> } : {}),
    ...(there.einkauf && item.isPurchased !== false && see === 'no' && facts.mainSupplier !== '' ? { einkauf: () => <MainSupplier name={facts.mainSupplier} /> } : {}),
    ...(answered ? { preise: () => <PriceFacts {...given} /> } : {}),
    ...(rules.hides('figures') || !answered ? {} : { verkauf: () => <SalesFacts {...given} /> }),
    ...(there.kosten && see === 'yes' ? { kosten: () => <CostFacts {...given} /> } : {}),
  };
  // A draft that holds nothing yet says one line instead of a page of empty boxes.
  const quiet = isNew || (item.status === 'draft' && !kept && item.defaultUnitPriceMinor === 0 && facts.mainSupplier === '');
  const boxName = (id: string) => t(`itemPage.tab.${id}`);
  const specs: BoxSpec[] = PAGE.boxes.flatMap((b) => {
    const content = draw[b.id];
    const open = door(b.id as TabId);
    return content === undefined ? [] : [{ ...b, title: boxName(b.id), icon: BOX_ICON[b.id], content, ...(open === null ? {} : { onOpen: open }) }];
  });

  const walk = walkFrom(pageWalk, workspaceId, item.id, book.items);
  const at = walk.findIndex((i) => i.id === item.id);
  const step = (by: 1 | -1) => {
    const to = at < 0 ? undefined : walk[at + by];
    return <IconButton quiet={false} icon={by < 0 ? 'previous' : 'next'} name={t(by < 0 ? 'item.page.previous' : 'item.page.next')} context={to?.name ?? t('itemPage.noMore')} placement="bottom" disabled={to === undefined} onClick={() => to !== undefined && navigate(address(to.id, tab))} />;
  };
  const hideable = hideableGroups(book.form);

  return (
    <Workspace
      panel={
        !isNew && (panel.id === HISTORY || changesOf !== null) ? (
          <ItemChanges key={`${item.id} ${changesOf ?? ''}`} workspaceId={workspaceId} item={item} book={book} about={changesOf} canEdit={canEdit} onRestored={record.reload} onClose={panel.close} />
        ) : panel.id !== 'fields' ? null : (
          <DockedPanel title={t('arrange.fields.title')} onClose={panel.close}>
            <FieldDrawer
              groups={GROUPS.map((g) => ({ id: g, label: t(`itemPage.group.${g}`), fields: seen(desk, fields.filter((f) => f.group === g && f.id !== 'base.name')).map((f) => ({ id: f.id, label: fieldLabel(t, f.id), words: t(`itemPage.words.${f.id}`), value: f.cost === true && see !== 'yes' ? '' : f.value(room) })) })).filter((g) => g.fields.length > 0)}
              pinned={w.now.fields}
              onPin={w.pin}
              hand={hand}
              cards={quiet ? [] : specs.map((b) => ({ id: b.id, title: b.title, on: w.now.boxes.find((x) => x.id === b.id)?.off !== true }))}
              onCard={(id, on) => w.showBox(id, on, boxName(id))}
            />
          </DockedPanel>
        )
      }
    >
      <div className="ipage" data-testid="item-page">
        <ItemAgent workspaceId={workspaceId} item={isNew ? null : item} tab={tab} units={facts.units !== null} canEdit={canEdit} door={door} />
        <SurfaceHeader
          title={item.name === '' ? t('item.new') : item.name}
          titleAside={item.sku === null || item.sku === undefined ? undefined : <span>{item.sku}</span>}
          back={{ path: '/items', label: t('item.title') }}
          record={{
            name: tab !== 'artikel' ? 'heading' : gone ? 'copy' : 'none',
            id: seat.current.id,
            says: [item.sku, item.name].filter(Boolean).join(' '),
            lead: (
              <>
                {step(-1)}
                {step(1)}
                <GoTo items={order} onOpen={(id) => navigate(address(id, tab))} />
              </>
            ),
          }}
          actions={
            <>
              <ViewsMenu views={w.views} current={w.view} changed={w.changed} onOpen={w.openView} onKeep={w.keepView} onRemove={w.removeView} onReset={w.reset} onUndo={w.undo} canUndo={w.canUndo} />
              <IconButton icon="customize" name={t('arrange.fields.title')} context={t('itemPage.fieldsHint')} placement="bottom" aria-pressed={panel.id === 'fields'} onClick={() => panel.toggle('fields')} />
              <PageViewMenu
                keys={['items.page_layout', 'items.margin_view', 'items.stats_period', ...(tab === 'einheiten' ? ['items.unit_old_sizes'] : [])]}
                allHref="/my-settings?area=items"
                small={false}
                extra={(close) => (
                  <>
                    {hideable.length === 0 ? null : <FormHide groups={hideable} />}
                    <Link className="btn btn--ghost btn--sm" to="/forms" onClick={close}>
                      {t('item.gear.form')}
                    </Link>
                  </>
                )}
              />
              <SurfaceHelp surface="ItemWorkspace" />
              {canEdit ? null : (
                <Tooltip content={t('itemPage.readOnly')}>
                  <span className="ipage-lock" role="img" aria-label={t('itemPage.readOnly')} tabIndex={0}>
                    <LockGlyph size={16} aria-hidden="true" />
                  </span>
                </Tooltip>
              )}
              {isNew || menu.length === 0 ? null : <OverflowMenu label={t('item.rowActions', { name: item.name })} items={menu} />}
            </>
          }
        />
        <WorkspaceTabs label={t('item.title')} tabs={tabs} fixed="artikel" value={w.now.tabs} activeId={tab} onOpen={(id) => openTab(id)} onMove={w.moveTab} onShow={w.showTab} onReset={w.resetTabs}>
          <div ref={page} tabIndex={-1} className="ipage-panel">
            {noRights === null || tab === 'einkauf' ? null : <ErrorBanner error={noRights} onRetry={askRights} context="read" />}
            {book.missed === null ? null : <ErrorBanner error={book.missed} onRetry={record.reload} context="read" />}
            {record.stale === null ? null : <ErrorBanner error={record.stale} onRetry={() => void atDesk.raise()} context="read" />}
            {tab !== 'artikel' ? (
              <div className="ipage-tab">
                <FiguresRoom figures={facts.figures}>
                <TabContent
                  key={n}
                  tab={tab}
                  desk={desk}
                  rules={rules}
                  facts={given}
                  items={book.items}
                  set={{
                    components: inSet,
                    asSet,
                    onSaved: (saved) => {
                      if (saved.length === 0) setAsSet(false);
                    },
                  }}
                />
                </FiguresRoom>
              </div>
            ) : (
              <>
                <RecordHead desk={desk} pinned={w.now.fields} hand={hand} onMove={w.stepField} onGone={setGone} />
                {quiet ? (
                  <div className="ipage-empty">
                    <p>{t(kept ? 'itemPage.emptyNew' : 'itemPage.emptyPlain')}</p>
                    {isNew || !canEdit || see !== 'yes' || item.isPurchased === false || !shown.includes('einkauf') ? null : (
                      <button type="button" className="btn btn--secondary btn--sm" onClick={() => openTab('einkauf')}>
                        {t('itemEinkauf.add')}
                      </button>
                    )}
                  </div>
                ) : <BoxBoard specs={specs} boxes={w.now.boxes} onChange={(next, how, id) => w.setBoxes(next, how, boxName(id))} />}
              </>
            )}
            <Done />
          </div>
        </WorkspaceTabs>
      </div>
      <FieldFlying hand={hand} />
      {w.line}
      {!asking ? null : (
        <ConfirmDialog
          message={t('item.confirmDelete', { name: item.name })}
          confirmLabel={t('item.confirmDeleteConfirm')}
          cancelLabel={t('item.cancel')}
          onConfirm={() => {
            setAsking(false);
            void remove();
          }}
          onCancel={() => setAsking(false)}
        />
      )}
    </Workspace>
  );
}
