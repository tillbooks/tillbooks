/**
 * J02 US-J02.10, Verkauf -> Gebinde (`/containers`): which containers with a deposit customers have, what comes back and what
 * is lost. The owner picked the view «Rücknahme» (25.12.2026) and its slip «Rechenzeile» (26.12.2026) and was shown the other
 * views and forms, so the gear of the page switches between them, per person:
 *
 *  - `containers.view`: `return` (default) one customer's slip; `by_customer` the list, a customer opens in it;
 *    `board` customers down, containers across.
 *  - `containers.slip`: `sum_line` (default), `slip`, `by_invoice` (see `Slip.tsx`).
 *
 * Nothing is worked out in money here: while somebody counts, `container_balance` answers what the slip would book, and the
 * press books exactly that (`container_return`, `container_keep`). Two settings of the company stand in the gear too, whether a
 * credit note waits as a draft (`containers.return_note`) and whether containers carry a deposit at all (`containers.deposits`).
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { DataTable } from '../../components/DataTable';
import { DateField } from '../../components/DateField';
import { HeadSearch } from '../../components/HeadSearch';
import { IconButton } from '../../components/IconButton';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Tabs } from '../../components/Tabs';
import { taxCodeHint, taxCodeName, type TaxCodeLike } from '../../components/TaxCodeCombobox';
import { useUndoToast } from '../../components/UndoToast';
import { CloseGlyph, VOCABULARY } from '../../components/icons';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, hasMessage, refusalText, useSkeletonHold } from '../../components/states';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, useT } from '../../i18n';
import { bookToday } from '../../lib/bookDay';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { plainNumber } from '../../lib/plainNumber';
import { usePref } from '../../lib/prefs';
import { useMedia } from '../../lib/useMedia';
import { useSetting } from '../../lib/useSetting';
import { codeRateClass, displayRateBp } from '../../lib/vatRates';
import { announceAttentionChanged } from '../Attention/attentionSummary';
import { CustomerBody, type BodyAct } from './CustomerBody';
import { History } from './History';
import { PlusSelect, Setup, type ItemOption, type SetContainer } from './Setup';
import { Act, Slip, Stop, type SlipProps, type TaxOption } from './Slip';
import { amount, linesOf, parseContainers, parseCustomers, parseDetail, parseProposals, pieces, sameCounts, type Container, type ContainersView, type Customer, type Detail, type Entry, type Keep, type Note, type Proposal, type Size, type SlipForm } from './containers';

const AgentGlyph = VOCABULARY.agent.glyph;
/** Digits come one after the other: one question for what stands when the fingers rest. */
const COUNT_PAUSE_MS = 120;
/** An answer that is lost is asked for again: at once, then every few seconds. */
const ASK_SOON_MS = 400;
const ASK_AGAIN_MS = 3000;
/** What a kept deposit can be taxed with: a rate of the company, or none. */
const KEPT_KINDS = new Set(['output', 'exempt', 'excluded']);

interface Rooms {
  size: Size;
  width: number;
}

/** How much room the page has. Read before the first paint, so it never shows in another form first. */
function useRoom(): [(el: HTMLElement | null) => void, Rooms] {
  const phone = useMedia('(max-width: 719px)');
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(1200);
  useLayoutEffect(() => {
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      const now = Math.round(el.getBoundingClientRect().width);
      if (now > 0) setWidth(now);
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [el]);
  return [setEl, { size: phone ? 'phone' : width < 860 ? 'mid' : 'wide', width }];
}

type Read = { state: 'loading' } | { state: 'denied'; refusal: Err } | { state: 'error'; error: Err } | { state: 'ok'; on: boolean; containers: Container[]; customers: Customer[] };

/** The list before its rows are read: six lines in its card. */
function Waiting() {
  const t = useT();
  return (
    <div className="containers__loading" role="status" aria-label={t('containers.waiting')}>
      {[0, 1, 2, 3, 4, 5].map((n) => (
        <div key={n}>
          <i />
          <i />
          <i />
        </div>
      ))}
    </div>
  );
}

function OneLine({ words, children }: { words: string; children?: ReactNode }) {
  return (
    <div className="containers__one">
      <span>{words}</span>
      {children}
    </div>
  );
}

interface ListProps {
  customers: readonly Customer[];
  containers: readonly Container[];
  keep: (c: Customer) => boolean;
  size: Size;
  names: readonly string[];
  proposed: ReadonlySet<string>;
  open: string | null;
  onOpen: (id: string | null) => void;
  onClearSearch: () => void;
}

/** «76 Harasse, 4 Fässer»: a line breaks between two of them, never inside one. */
function Pieces({ of: c, names }: { of: Customer; names: readonly string[] }) {
  return c.held.map((h, i) => (
    <Fragment key={h.itemId}>
      {i > 0 && ', '}
      <span className="containers__whole">{pieces(plainNumber(h.out), h.out === 1, h.name, names)}</span>
    </Fragment>
  ));
}

function NothingFound({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <div className="containers__none">
      {t('containers.none.title')}
      <button type="button" className="btn btn--ghost" onClick={onClose}>
        {t('containers.none.close')}
      </button>
    </div>
  );
}

/** The customers with containers, the largest deposit first. `slim`: beside a slip. `body`: a customer opens in its place. */
function CustomerList({ customers, keep, size, names, proposed, open, onOpen, onClearSearch, slim = false, body }: ListProps & { slim?: boolean; body?: ((c: Customer) => ReactNode) | undefined }) {
  const t = useT();
  const cur = t('containers.cur');
  const columns = useMemo<TableColumn<Customer>[]>(() => {
    const deposit: TableColumn<Customer> = {
      key: 'deposit',
      header: t('containers.col.deposit', { cur }),
      sortOnly: true,
      align: 'end',
      width: slim ? 126 : size === 'wide' ? 150 : 134,
      value: (c) => c.depositMinor,
      render: (c) => <span className="t-num">{size === 'phone' ? `${cur} ${amount(c.depositMinor)}` : amount(c.depositMinor)}</span>,
    };
    const name: TableColumn<Customer> = {
      key: 'name',
      header: t('containers.col.customer'),
      name: true,
      sortOnly: true,
      value: (c) => c.name,
      render: (c) => (
        <span className="containers__name">
          <span className="containers__nameLine">
            {c.name}
            {proposed.has(c.id) && <AgentGlyph size={16} aria-label={t('containers.proposal1')} />}
          </span>
          {size === 'phone' && <small>
              <Pieces of={c} names={names} />
              {c.since !== null && `, ${t('containers.since', { date: formatDate(c.since) })}`}
            </small>}
        </span>
      ),
    };
    if (slim || size === 'phone') return [name, deposit];
    return [
      name,
      { key: 'pieces', header: t('containers.col.container'), sortOnly: true, width: size === 'wide' ? 384 : 200, value: (c) => c.held.reduce((n, h) => n + h.out, 0), render: (c) => <span className="containers__wrapWords"><Pieces of={c} names={names} /></span> },
      { key: 'since', header: t('containers.col.since'), sortOnly: true, align: 'end', width: size === 'wide' ? 128 : 112, value: (c) => c.since ?? '', render: (c) => <span className="t-num">{c.since === null ? '' : formatDate(c.since)}</span> },
      deposit,
    ];
  }, [t, cur, size, slim, names, proposed]);
  const list = useTableList<Customer>({ id: `containers.customers.${slim ? 'slim' : size}`, columns, rows: customers, rowKey: (c) => c.id, loads: 'all', keep });
  const total = list.rows.reduce((n, c) => n + c.depositMinor, 0);
  return (
    <DataTable
      plain
      list={list}
      caption={t('containers.tab.customers')}
      noMatch={<NothingFound onClose={() => { list.view.clearAll(); onClearSearch(); }} />}
      {...(slim || size === 'phone' || list.rows.length === 0 ? {} : { footer: [{ key: 'name', content: t('containers.total') }, { key: 'deposit', content: <span className="t-num">{amount(total)}</span> }] })}
      {...(body === undefined
        ? { onRowClick: (c: Customer) => onOpen(c.id === open && slim ? null : c.id), rowLabel: (c: Customer) => t('containers.open', { name: c.name }), isRowCurrent: (c: Customer) => c.id === open }
        : { expand: { label: (c: Customer) => t('containers.open', { name: c.name }), openKey: open, onOpenChange: onOpen, render: (c: Customer) => <div className="containers__op">{body(c)}</div> } })}
    />
  );
}

/** «Übersichtstafel»: customers down, containers across. A figure opens its customer for this one container. */
function Board({ customers, containers, keep, size, names, open, onOpen, onClearSearch, only, onOnly, body }: ListProps & { only: string | null; onOnly: (id: string, itemId: string) => void; body: (c: Customer) => ReactNode }) {
  const t = useT();
  const cur = t('containers.cur');
  // A container that is none any more stays a column while somebody still has one.
  const kinds = useMemo(() => {
    const all = new Map(containers.map((c) => [c.itemId, c.name]));
    for (const c of customers) for (const h of c.held) if (!all.has(h.itemId)) all.set(h.itemId, h.name);
    return [...all].map(([itemId, name]) => ({ itemId, name }));
  }, [containers, customers]);
  const cell = useCallback(
    (c: Customer, k: { itemId: string; name: string }) => {
      const h = c.held.find((x) => x.itemId === k.itemId);
      if (h === undefined) return null;
      return (
        <button
          type="button"
          className="containers__cell t-num"
          aria-expanded={open === c.id && only === k.itemId}
          aria-label={t('containers.board.cell', { name: c.name, pieces: pieces(plainNumber(h.out), h.out === 1, h.name, names) })}
          onClick={(e) => {
            e.stopPropagation();
            if (open === c.id && only === k.itemId) onOpen(null);
            else onOnly(c.id, k.itemId);
          }}
        >
          {size === 'phone' && <small>{(k.name.split(/\s+/)[0] ?? '').split('-')[0]}</small>}
          {plainNumber(h.out)}
        </button>
      );
    },
    [open, only, onOpen, onOnly, size, names, t],
  );
  const columns = useMemo<TableColumn<Customer>[]>(() => {
    const deposit: TableColumn<Customer> = { key: 'deposit', header: t('containers.col.deposit', { cur }), sortOnly: true, align: 'end', width: size === 'wide' ? 146 : 122, value: (c) => c.depositMinor, render: (c) => <span className="t-num">{size === 'phone' ? `${cur} ${amount(c.depositMinor)}` : amount(c.depositMinor)}</span> };
    const name: TableColumn<Customer> = {
      key: 'name',
      header: t('containers.col.customer'),
      name: true,
      sortOnly: true,
      value: (c) => c.name,
      render: (c) => (
        <span className="containers__name">
          {c.name}
          {size === 'phone' && <span className="containers__cells">{kinds.filter((k) => c.held.some((h) => h.itemId === k.itemId)).map((k) => <span key={k.itemId}>{cell(c, k)}</span>)}</span>}
        </span>
      ),
    };
    if (size === 'phone') return [name, deposit];
    return [
      name,
      ...kinds.map((k): TableColumn<Customer> => ({ key: `c:${k.itemId}`, header: size === 'wide' ? k.name : (k.name.split(/\s+/)[0] ?? k.name), sortOnly: true, align: 'end', control: true, width: size === 'wide' ? 144 : 100, value: (c) => c.held.find((h) => h.itemId === k.itemId)?.out ?? 0, render: (c) => cell(c, k) })),
      deposit,
    ];
  }, [t, cur, size, kinds, cell]);
  const list = useTableList<Customer>({ id: `containers.board.${size}`, columns, rows: customers, rowKey: (c) => c.id, loads: 'all', keep });
  const sum = (f: (c: Customer) => number) => list.rows.reduce((n, c) => n + f(c), 0);
  return (
    <DataTable
      plain
      list={list}
      caption={t('containers.tab.customers')}
      noMatch={<NothingFound onClose={() => { list.view.clearAll(); onClearSearch(); }} />}
      {...(size === 'phone' || list.rows.length === 0
        ? {}
        : {
            footer: [
              { key: 'name', content: t('containers.total') },
              ...kinds.map((k) => ({ key: `c:${k.itemId}`, content: <span className="t-num">{plainNumber(sum((c) => c.held.find((h) => h.itemId === k.itemId)?.out ?? 0))}</span> })),
              { key: 'deposit', content: <span className="t-num">{amount(sum((c) => c.depositMinor))}</span> },
            ],
          })}
      expand={{
        label: (c) => t('containers.open', { name: c.name }),
        openKey: open,
        onOpenChange: (id) => {
          const first = customers.find((c) => c.id === id)?.held[0];
          if (id === null || first === undefined) onOpen(null);
          else onOnly(id, first.itemId);
        },
        render: (c) => <div className="containers__op">{body(c)}</div>,
      }}
    />
  );
}

/** What the slip of one customer asks of the engine, as one key: a changed key is a new question. */
const questionOf = (entry: Entry, asks: boolean): Record<string, unknown> => ({
  ...(asks ? { back: linesOf(entry.back), kept: linesOf(entry.lost), ...(entry.day === null ? {} : { onDay: entry.day }), ...(entry.tax === null ? {} : { taxCode: entry.tax }) } : {}),
});

export function Containers() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [view] = usePref<string>('containers.view') as unknown as [ContainersView];
  const [form] = usePref<string>('containers.slip') as unknown as [SlipForm];
  const canSwitch = useCan(CAP.manageSettings);
  const canWrite = useCan(CAP.manageMasterData);
  const canIssue = useCan(CAP.issue);
  const canPost = useCan('post');
  const canCancel = useCan(CAP.cancelBookings);
  const canDecide = useCan('manage_agent_dial');
  const returnNote = useSetting(workspaceId, 'containers.return_note');
  const deposits = useSetting(workspaceId, 'containers.deposits');
  const issues = returnNote === 'issue';
  // A credit note that is issued at once is booked too.
  const can = { back: canIssue && (!issues || canPost), backRight: canIssue ? ('post' as const) : ('issue' as const), lost: canPost, decide: canDecide };
  const [box, room] = useRoom();
  const { size, width } = room;
  const today = bookToday();
  const toast = useUndoToast('pill');

  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [readNo, setReadNo] = useState(0);
  const [tab, setTab] = useState<'customers' | 'containers'>('customers');
  const [query, setQuery] = useState('');
  const [asOf, setAsOf] = useState<string | null>(null);
  /** The open customer; `undefined` until somebody chose, and then the slip opens on the largest deposit. */
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const [only, setOnly] = useState<string | null>(null);
  const [side, setSide] = useState<'slip' | 'history'>('slip');
  const [bodyAct, setBodyAct] = useState<BodyAct>('back');
  const [entries, setEntries] = useState<ReadonlyMap<string, Entry>>(new Map());
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [items, setItems] = useState<ItemOption[]>([]);
  const [codes, setCodes] = useState<TaxCodeLike[]>([]);
  const [openContainer, setOpenContainer] = useState<string | null>(null);
  const [stillOut, setStillOut] = useState<{ itemId: string; n: number } | null>(null);
  const [taxed, setTaxed] = useState<ItemOption | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ contactId: string; side: 'back' | 'lost'; error: Err } | null>(null);
  const showSkeleton = useSkeletonHold(read.state === 'loading');
  const seq = useRef(0);
  const running = useRef(false);
  /** The page is there: a lost answer is asked for again only while it is. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /** No answer yet to what was pressed. Until there is one, nothing else is written (docs/planning/lane-rulings/gebinde-lost-answer-design.md). */
  const [silent, setSilent] = useState(false);

  const load = useCallback(
    async (quiet: boolean) => {
      if (workspaceId === null) return;
      const mine = ++seq.current;
      if (!quiet) setRead({ state: 'loading' });
      const [balance, list, drafted] = await Promise.all([
        client.call('container_balance', { workspaceId, ...(asOf === null ? {} : { asOf }) }),
        client.call('container_list', { workspaceId }),
        client.call('list_drafted_actions', { workspaceId, status: 'pending' }),
      ]);
      if (mine !== seq.current) return;
      const error = isErr(balance.body) ? balance.body : isErr(list.body) ? list.body : null;
      if (error !== null && error.error !== 'setting_off') return setRead(error.error === 'permission_denied' ? { state: 'denied', refusal: error } : { state: 'error', error });
      setProposals(isErr(drafted.body) || asOf !== null ? [] : parseProposals(drafted.body));
      setRead({ state: 'ok', on: error === null, containers: error === null ? parseContainers(list.body) : [], customers: error === null ? parseCustomers(balance.body) : [] });
      setReadNo((n) => n + 1);
    },
    [client, workspaceId, asOf],
  );
  // A day before today is another reading of the same page: what stands stays until it is there.
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    void load(loaded.current === workspaceId);
    loaded.current = workspaceId;
  }, [load, workspaceId]);

  const loadItems = useCallback(async () => {
    if (workspaceId === null) return;
    const { body } = await client.call('list_items', { workspaceId });
    if (isErr(body)) return;
    const found = (body as { items?: unknown }).items;
    setItems(
      (Array.isArray(found) ? found : [])
        .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.id === 'string' && r.archived !== true)
        .map((r) => ({
          id: String(r.id),
          name: String(r.name ?? ''),
          unit: typeof r.unit === 'string' && r.unit !== '' ? r.unit : null,
          priceMinor: typeof r.defaultUnitPriceMinor === 'number' ? r.defaultUnitPriceMinor : 0,
          currency: typeof r.currency === 'string' ? r.currency : '',
          taxCode: typeof r.defaultTaxCode === 'string' && r.defaultTaxCode !== '' && r.defaultTaxCode !== 'none' ? r.defaultTaxCode : null,
        })),
    );
  }, [client, workspaceId]);
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void loadItems();
    void client.call('vat_codes', { workspaceId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const found = (body as { taxCodes?: unknown }).taxCodes;
      setCodes((Array.isArray(found) ? found : []).filter((c): c is TaxCodeLike & { active?: boolean } => c !== null && typeof c === 'object' && typeof c.code === 'string' && c.active !== false && c.deactivatedAt == null));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, loadItems]);

  const units = useMemo(() => items.map((i) => ({ ...i, unit: i.unit !== null && hasMessage(`item.unit.${i.unit}`) ? t(`item.unit.${i.unit}`) : i.unit })), [items, t]);
  const taxes = useMemo<TaxOption[]>(() => {
    const rated = codes
      .filter((c) => KEPT_KINDS.has(c.kind))
      .map((c) => {
        const rate = displayRateBp(c.kind, c.rateBp, today);
        const short = rate > 0 ? `${(rate / 100).toFixed(1)} %` : taxCodeName(t, c, today);
        const cls = codeRateClass(c.kind, c.rateBp);
        return { code: c.code, rate, short, label: rate > 0 && cls !== null ? `${t(`containers.rate.${cls}`)} ${short}` : rate > 0 ? `${taxCodeHint(t, c)} ${short}` : short };
      });
    // The usual rate first.
    rated.sort((a, b) => b.rate - a.rate);
    return [...rated.map(({ rate: _rate, ...o }) => o), { code: 'none', label: t('taxCode.none'), short: t('taxCode.none') }];
  }, [codes, t, today]);

  const containers = read.state === 'ok' ? read.containers : [];
  const customers = useMemo(() => (read.state === 'ok' ? read.customers : []), [read]);
  const names = useMemo(() => [...new Set([...(read.state === 'ok' ? read.containers.map((c) => c.name) : []), ...customers.flatMap((c) => c.held.map((h) => h.name))])], [read, customers]);
  const proposed = useMemo(() => new Set(proposals.map((p) => p.contactId)), [proposals]);

  const q = query.trim().toLocaleLowerCase('de-CH');
  const keepCustomer = useCallback((c: Customer) => q === '' || [c.name, ...c.held.map((h) => h.name)].some((s) => s.toLocaleLowerCase('de-CH').includes(q)), [q]);
  const keepContainer = useCallback((c: Container) => q === '' || [c.name, ...c.holds.map((h) => h.name)].some((s) => s.toLocaleLowerCase('de-CH').includes(q)), [q]);

  // --- the open customer ------------------------------------------------------------------------------------------------
  const picks = view === 'return';
  const open = tab !== 'customers' ? null : chosen === undefined ? (picks && q === '' ? (customers[0]?.id ?? null) : null) : chosen;
  const lastName = useRef(new Map<string, string>());
  for (const c of customers) lastName.current.set(c.id, c.name);
  // The customer whose last container just came back stays open, with nothing left.
  const customer = useMemo<Customer | null>(() => (open === null ? null : (customers.find((c) => c.id === open) ?? { id: open, name: lastName.current.get(open) ?? '', held: [], depositMinor: 0, since: null })), [open, customers]);
  const mine = useMemo(() => ({ back: proposals.find((p) => p.contactId === open && p.act === 'back'), lost: proposals.find((p) => p.contactId === open && p.act === 'lost') }), [proposals, open]);
  /** What was typed; before that what an agent proposes stands in the fields. */
  const entry = useMemo<Entry>(() => {
    const typed = open === null ? undefined : entries.get(open);
    return typed ?? { back: mine.back?.counts ?? {}, lost: mine.lost?.counts ?? {}, day: mine.lost?.onDay ?? null, tax: mine.lost?.taxCode ?? null };
  }, [entries, open, mine]);
  const setEntry = useCallback(
    (next: Entry) => {
      if (open === null) return;
      setRefused(null);
      setEntries((now) => new Map(now).set(open, next));
    },
    [open],
  );
  const forget = (contactId: string, which: 'back' | 'lost') =>
    setEntries((now) => {
      const held = now.get(contactId) ?? entry;
      return new Map(now).set(contactId, { ...held, [which]: {} });
    });

  const shownCustomer = useMemo<Customer | null>(() => (customer === null || only === null || view !== 'board' ? customer : { ...customer, held: customer.held.filter((h) => h.itemId === only) }), [customer, only, view]);
  const over = shownCustomer?.held.some((h) => Number(entry.back[h.itemId] || 0) + Number(entry.lost[h.itemId] || 0) > h.free) ?? false;
  const asks = asOf === null && !over && linesOf(entry.back).length + linesOf(entry.lost).length > 0;
  const question = JSON.stringify({ contactId: open, readNo, asOf, ...questionOf(entry, asks) });
  const [answer, setAnswer] = useState<{ question: string; contactId: string; detail: Detail } | null>(null);
  const [askFailed, setAskFailed] = useState<{ question: string; error: Err } | null>(null);
  const asked = useRef('');
  useEffect(() => {
    if (workspaceId === null || open === null || read.state !== 'ok' || !read.on) return undefined;
    asked.current = question;
    // The first look at a customer is not typing: it does not wait.
    const wait = answer?.contactId === open ? COUNT_PAUSE_MS : 0;
    const timer = setTimeout(() => {
      void client.call('container_balance', { workspaceId, contactId: open, ...(asOf === null ? {} : { asOf }), ...questionOf(entry, asks) }).then(({ body }) => {
        if (asked.current !== question) return;
        if (isErr(body)) return setAskFailed({ question, error: body });
        setAskFailed(null);
        setAnswer({ question, contactId: open, detail: parseDetail(body) });
      });
    }, wait);
    return () => clearTimeout(timer);
    // `question` holds everything that is asked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [question, client, workspaceId, read.state]);
  const detail = answer !== null && answer.contactId === open ? answer.detail : null;
  const settled = answer?.question === question;

  const show = (id: string | null) => {
    setChosen(id);
    setSide('slip');
    setBodyAct('back');
    setOnly(null);
    setRefused(null);
    setQuery('');
  };

  // --- what is booked ---------------------------------------------------------------------------------------------------
  const once = async (run: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await run();
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  /** Changes that are typed or switched stand in one line, each after the write before it, so the last one stands. */
  const line = useRef<Promise<void>>(Promise.resolve());
  const inTurn = (run: () => Promise<void>): Promise<void> => {
    const mine = line.current.then(async () => {
      while (running.current && alive.current) await new Promise((resolve) => setTimeout(resolve, 40));
      if (alive.current) await once(run);
    });
    line.current = mine.catch(() => undefined);
    return mine;
  };
  /**
   * One write, asked under one key until the answer is clear: what was pressed is booked once or refused, never left open. The
   * engine does a key once and repeats its answer, so asking again is safe. `unexpected_error` twice in a row is a refusal:
   * asked again, the engine would have answered what it had written.
   */
  const call = async (verb: string, input: Record<string, unknown>) => {
    const idempotencyKey = crypto.randomUUID();
    let said = false;
    let threw = 0;
    try {
      for (let asked = 1; ; asked++) {
        const { body } = await client.call(verb, { workspaceId, ...input, idempotencyKey });
        if (!isErr(body)) return body;
        threw = body.error === 'unexpected_error' ? threw + 1 : 0;
        // A busy ledger says so before it looks the key up: what was booked is booked all the same.
        if (body.error !== 'transport_error' && body.retryable !== true && threw !== 1) return body;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, asked === 1 ? ASK_SOON_MS : ASK_AGAIN_MS);
          if (asked === 1) return;
          said = true;
          setSilent(true);
          toast.refuse(t('containers.silent.line'), {
            label: t('containers.silent.again'),
            run: () => {
              clearTimeout(timer);
              resolve();
            },
          });
        });
        // Whoever left the page asks for nothing more: it reads the books anew when it is opened again.
        if (!alive.current) return body;
      }
    } finally {
      if (said) {
        setSilent(false);
        toast.clear();
      }
    }
  };
  /** An undo step: what it takes back, one call each; the first refusal is said, and what is done already does not run again. */
  const undoing = (steps: readonly [string, Record<string, unknown>][]) => {
    const left = [...steps];
    return async (): Promise<boolean> => {
      let refusal: Err | null = null;
      if (running.current) return false;
      await once(async () => {
        for (let step = left[0]; step !== undefined && refusal === null; step = left[0]) {
          const body = await call(step[0], step[1]);
          if (isErr(body)) refusal = body;
          else left.shift();
        }
        if (refusal !== null) toast.refuse(refusalText(t, refusal, { own: 'containers.errors' }));
        await load(true);
      });
      return refusal === null;
    };
  };

  const decline = (p: Proposal) =>
    void once(async () => {
      const body = await call('reject_drafted_action', { actionId: p.actionId });
      if (isErr(body)) toast.refuse(refusalText(t, body));
      else setEntries((now) => new Map([...now].filter(([id]) => id !== p.contactId)));
      announceAttentionChanged();
      await load(true);
    });

  const book = (which: 'back' | 'lost') =>
    void once(async () => {
      if (open === null || !settled) return;
      const contactId = open;
      const back = linesOf(entry.back);
      const lost = linesOf(entry.lost);
      const day = entry.day ?? today;
      const p = mine[which];
      // Taken as it is, beside the same count of what comes back, the proposal itself runs; changed, the person's own counts are booked and the proposal goes.
      const untouched =
        p !== undefined && sameCounts(p.counts, entry[which]) && (which === 'back' || (day === (p.onDay ?? today) && (entry.tax ?? null) === p.taxCode && sameCounts(p.beside, entry.back)));
      const body = untouched
        ? await call('approve_drafted_action', { actionId: p.actionId })
        : which === 'back'
          ? await call('container_return', { contactId, lines: back })
          : await call('container_keep', { contactId, lines: lost, onDay: day, ...(entry.tax === null ? {} : { taxCode: entry.tax }), ...(back.length === 0 ? {} : { beside: back }) });
      if (isErr(body)) {
        setRefused({ contactId, side: which, error: body });
        await load(true);
        return;
      }
      if (p !== undefined) {
        if (!untouched) await call('reject_drafted_action', { actionId: p.actionId });
        announceAttentionChanged();
      }
      // An approval answers with what the act answered.
      const done = (untouched ? ((body as { result?: unknown }).result ?? body) : body) as Record<string, unknown>;
      forget(contactId, which);
      await load(true);
      if (which === 'back') {
        const notes = (Array.isArray(done.creditNotes) ? done.creditNotes : []) as { creditNoteId: string; status: string }[];
        const drafts = notes.every((n) => n.status === 'draft');
        const sum = `${t('containers.cur')} ${amount(typeof done.amountMinor === 'number' ? done.amountMinor : 0)}`;
        toast.say(t(`containers.said.${drafts ? 'drafted' : 'issued'}${notes.length === 1 ? '1' : 'N'}`, { n: String(notes.length), amount: sum }), drafts || canCancel ? undoing(notes.map((n) => ['transition_document', { documentId: n.creditNoteId, to: 'cancelled' }])) : undefined);
      } else {
        const keep = (done.keep ?? {}) as { id?: unknown; amountMinor?: unknown };
        toast.say(t('containers.said.kept', { amount: `${t('containers.cur')} ${amount(typeof keep.amountMinor === 'number' ? keep.amountMinor : 0)}` }), canCancel ? undoing([['container_keep', { keepId: keep.id, takeBack: true, onDay: day }]]) : undefined);
      }
    });

  const cancelNote = (n: Note) =>
    void once(async () => {
      const body = await call('transition_document', { documentId: n.id, to: 'cancelled' });
      await load(true);
      if (isErr(body)) return toast.refuse(refusalText(t, body, { own: 'containers.errors' }));
      if (n.status !== 'draft') return toast.say(t('containers.said.cancelled', { number: n.number ?? '' }));
      // The draft written again against the same lines of the same invoice.
      toast.say(t('containers.said.discarded'), undoing([['create_credit_note', { fromInvoiceId: n.invoiceId, mode: 'partial', orderEffect: 'none', reason: t('containers.slip.reason'), lines: n.lines.map((l) => ({ position: l.position, quantityMilli: l.qty * 1000 })) }]]));
    });
  const takeBack = (k: Keep) =>
    void once(async () => {
      const body = await call('container_keep', { keepId: k.id, takeBack: true });
      await load(true);
      if (isErr(body)) return toast.refuse(refusalText(t, body, { own: 'containers.errors' }));
      toast.say(t('containers.said.takenBack'));
    });

  // --- what is a container ----------------------------------------------------------------------------------------------
  const setContainer: SetContainer = async (c, change, said) => {
    let done = false;
    await inTurn(async () => {
      const body = await call('container_set', { itemId: c.itemId, ...change });
      if (isErr(body)) return toast.refuse(refusalText(t, body, { own: 'containers.errors' }));
      done = true;
      await load(true);
    });
    if (!done) return false;
    if (said !== undefined) toast.say(said, undoing([['container_set', { itemId: c.itemId, holds: c.holds.map((h) => ({ itemId: h.itemId, qty: h.qty })), keptTaxCode: c.keptTaxCode }]]));
    return true;
  };
  const endContainer = (c: Container) =>
    void once(async () => {
      const body = await call('container_set', { itemId: c.itemId, isContainer: false });
      if (isErr(body)) {
        if (body.error === 'containers_still_out') return setStillOut({ itemId: c.itemId, n: Number(body.stillOut ?? 0) });
        return toast.refuse(refusalText(t, body, { own: 'containers.errors' }));
      }
      setOpenContainer(null);
      await load(true);
      toast.say(t('containers.setup.said.ended', { name: c.name }), undoing([['container_set', { itemId: c.itemId, holds: c.holds.map((h) => ({ itemId: h.itemId, qty: h.qty })), keptTaxCode: c.keptTaxCode }]]));
    });
  const addContainer = (itemId: string) => {
    const item = items.find((i) => i.id === itemId);
    if (item === undefined) return;
    if (item.taxCode !== null) return setTaxed(item);
    setTaxed(null);
    void once(async () => {
      const body = await call('container_set', { itemId });
      if (isErr(body)) return toast.refuse(refusalText(t, body, { own: 'containers.errors' }));
      await load(true);
      setOpenContainer(itemId);
      toast.say(t('containers.setup.said.added', { name: item.name }), undoing([['container_set', { itemId, isContainer: false }]]));
    });
  };
  const untax = (item: ItemOption) =>
    void once(async () => {
      const body = await call('update_item', { itemId: item.id, patch: { defaultTaxCode: null } });
      if (isErr(body)) return toast.refuse(refusalText(t, body));
      setTaxed(null);
      await loadItems();
    });

  const setting = (key: string, value: string) =>
    inTurn(async () => {
      const body = await call('settings_set', { key, value });
      if (isErr(body)) toast.refuse(refusalText(t, body));
      else await load(true);
    });

  // Escape closes the slip, once nothing above it is open.
  useEffect(() => {
    if (open === null) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"], [role="listbox"], [role="menu"], .page-view__panel, .date-field__pop') !== null) return;
      setChosen(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  if (workspaceId === null) return <NoWorkspaceState body={t('containers.noWorkspace')} />;

  const cur = t('containers.cur');
  const switchedOn = deposits === undefined ? read.state !== 'ok' || read.on : deposits === 'on';
  const gear = (
    <PageViewMenu
      roomy
      keys={view === 'return' ? ['containers.view', 'containers.slip'] : ['containers.view']}
      labels={{ 'containers.view': t('containers.gear.view'), 'containers.slip': t('containers.gear.slip') }}
      tables={false}
      reset={false}
      lead={
        <>
          <div className="page-view__choice">
            <span className="page-view__label" id="containers-as-of">
              {t('containers.gear.asOf')}
            </span>
            <DateField value={asOf} max={today} draft placeholder={t('containers.gear.today')} ariaLabel={t('containers.gear.asOf')} className="containers__asOf" onChange={(next) => setAsOf(next === null || next >= today ? null : next)} />
          </div>
          <div className="page-view__choice">
            <span className="page-view__label" id="containers-note">
              {t('containers.gear.note')}
            </span>
            <Segmented
              labelledBy="containers-note"
              value={issues ? 'issue' : 'draft'}
              disabled={!canSwitch || silent}
              options={[
                { value: 'draft', label: t('containers.gear.draft') },
                { value: 'issue', label: t('containers.gear.issue') },
              ]}
              onChange={(v) => void setting('containers.return_note', v)}
            />
          </div>
          <div className="page-view__choice">
            <span className="page-view__label" id="containers-on">
              {t('containers.gear.on')}
            </span>
            <Segmented
              labelledBy="containers-on"
              value={switchedOn ? 'on' : 'off'}
              disabled={!canSwitch || silent}
              options={[
                { value: 'off', label: t('containers.gear.off') },
                { value: 'on', label: t('containers.gear.onWord') },
              ]}
              onChange={(v) => void setting('containers.deposits', v)}
            />
          </div>
        </>
      }
    />
  );

  const slipProps = (c: Customer): SlipProps => ({
    customer: c,
    form,
    size,
    tight: form === 'sum_line' ? width < 1040 : form === 'slip' ? (width < 980 ? width : width - 320) < 800 : width < 900,
    detail,
    settled,
    entry,
    onEntry: setEntry,
    names,
    issues,
    can,
    busy,
    silent,
    refused: refused?.contactId === c.id ? refused : askFailed?.question === question ? { side: linesOf(entry.back).length > 0 ? 'back' : 'lost', error: askFailed.error } : null,
    proposals: mine,
    taxes,
    today,
    asOf,
    onToday: () => setAsOf(null),
    onBook: book,
    onDecline: decline,
  });
  const history = (c: Customer, itemId?: string) => (
    <History detail={detail} size={size} names={names} stillMinor={itemId === undefined ? c.depositMinor : (c.held.find((h) => h.itemId === itemId)?.depositMinor ?? 0)} itemId={itemId} asOf={asOf} can={{ back: canIssue, lost: canPost, cancel: canCancel }} busy={busy} onCancel={cancelNote} onTakeBack={takeBack} />
  );
  const sides = (
    <Segmented
      label={t('containers.tab.sides')}
      value={side}
      onChange={setSide}
      options={[
        { value: 'slip', label: t('containers.tab.slip') },
        { value: 'history', label: t('containers.tab.history') },
      ]}
    />
  );
  const pane = (c: Customer, pick: boolean) => (
    <div className="containers__card" key={c.id}>
      <div className="containers__sh" data-pick={pick || undefined}>
        {pick ? (
          <Select className="containers__who" value={c.id} ariaLabel={t('containers.col.customer')} options={(customers.some((x) => x.id === c.id) ? customers : [c, ...customers]).map((x) => ({ value: x.id, label: x.name }))} onChange={show} />
        ) : (
          <h2>{c.name}</h2>
        )}
        <span className="containers__dim t-num">{t('containers.deposit', { amount: `${cur} ${amount(c.depositMinor)}` })}</span>
        <span className="containers__gap" />
        {sides}
        {!pick && <IconButton icon="close" small context={t('containers.closeCustomer')} name={t('containers.closeCustomer')} onClick={() => show(null)} />}
      </div>
      {side === 'history' ? history(c) : <Slip {...slipProps(c)} />}
    </div>
  );

  const listProps: ListProps = { customers, containers, keep: keepCustomer, size, names, proposed, open, onOpen: show, onClearSearch: () => setQuery('') };
  const customersBody = (): ReactNode => {
    if (view === 'board') {
      return (
        <Board
          {...listProps}
          only={only}
          onOnly={(id, itemId) => {
            show(id);
            setOnly(itemId);
            // One container is counted at a time: nothing of another one is left on the slip.
            setEntries((now) => new Map([...now].filter(([x]) => x !== id)));
          }}
          body={(c) => (shownCustomer === null || shownCustomer.id !== c.id ? null : <CustomerBody slip={slipProps(shownCustomer)} act={bodyAct} onAct={setBodyAct} history={history(c, only ?? undefined)} />)}
        />
      );
    }
    if (view === 'by_customer') return <CustomerList {...listProps} body={(c) => <CustomerBody slip={slipProps(c)} act={bodyAct} onAct={setBodyAct} history={history(c)} />} />;
    if (form === 'by_invoice') {
      return (
        <CustomerList
          {...listProps}
          body={(c) => (
            <>
              <div className="containers__pick">{sides}</div>
              {side === 'history' ? history(c) : <Slip {...slipProps(c)} />}
            </>
          )}
        />
      );
    }
    if (customer === null) return <CustomerList {...listProps} />;
    if (form === 'sum_line') return pane(customer, true);
    if (size === 'phone' || width < 980) return pane(customer, false);
    return (
      <div className="containers__md">
        <CustomerList {...listProps} slim />
        {pane(customer, false)}
      </div>
    );
  };

  let body: ReactNode;
  if (read.state === 'loading') body = showSkeleton ? <Waiting /> : null;
  else if (read.state === 'denied') body = <PermissionDenied refusal={read.refusal} />;
  else if (read.state === 'error') body = <ErrorBanner error={read.error} onRetry={() => void load(false)} />;
  else if (!switchedOn && (tab === 'containers' || customers.length === 0)) {
    body = (
      <OneLine words={t('containers.off.title')}>
        <Act label={t('containers.off.action')} tone="secondary" can={canSwitch} right={t('containers.right.settings')} onPress={() => void setting('containers.deposits', 'on')} />
      </OneLine>
    );
  } else if (tab === 'containers') {
    body =
      containers.length === 0 ? (
        <OneLine words={t('containers.setup.none')} />
      ) : (
        <Setup
          key={size}
          containers={containers}
          items={units}
          keep={keepContainer}
          size={size}
          taxes={taxes}
          canWrite={canWrite}
          open={openContainer}
          onOpen={(id) => {
            setOpenContainer(id);
            setStillOut(null);
          }}
          onSet={setContainer}
          onEnd={endContainer}
          stillOut={stillOut}
          onShow={(c) => {
            setStillOut(null);
            setTab('customers');
            show(null);
            setQuery(c.name);
          }}
          onClearSearch={() => setQuery('')}
        />
      );
  } else if (customers.length === 0 && customer === null) {
    body = (
      <OneLine words={t('containers.none.customer')}>
        <button type="button" className="btn btn--secondary" onClick={() => setTab('containers')}>
          {t('containers.none.define')}
        </button>
      </OneLine>
    );
  } else body = customersBody();

  const first = proposals[0];
  const shownProposal = first !== undefined && tab === 'customers' && open === first.contactId && side === 'slip';
  const proposalWords = proposals.length === 1 ? t('containers.proposal1') : t('containers.proposalN', { n: String(proposals.length) });
  const chips = (
    <>
      {asOf !== null && (
        <button type="button" className="containers__pill" onClick={() => setAsOf(null)}>
          {t('containers.past.chip', { date: formatDate(asOf) })}
          <CloseGlyph size={16} aria-hidden="true" />
        </button>
      )}
      {first !== undefined &&
        (shownProposal ? (
          <span className="containers__pill is-agent">
            <AgentGlyph size={16} aria-hidden="true" />
            {proposalWords}
          </span>
        ) : (
          <button
            type="button"
            className="containers__pill is-agent"
            onClick={() => {
              setTab('customers');
              show(first.contactId);
              setBodyAct(first.act);
              if (view === 'board') setOnly(Object.keys(first.counts)[0] ?? null);
            }}
          >
            <AgentGlyph size={16} aria-hidden="true" />
            {proposalWords}
          </button>
        ))}
    </>
  );
  const candidates = items.filter((i) => !containers.some((c) => c.itemId === i.id));
  const rateOf = (code: string) => taxes.find((x) => x.code === code)?.short ?? code;
  const answered = read.state === 'ok' || read.state === 'loading';

  return (
    <section ref={box} className="containers" data-view={view} data-size={size}>
      <SurfaceHeader
        title={t('containers.title')}
        titleAside={asOf !== null || first !== undefined ? <span className="containers__chips">{chips}</span> : undefined}
        actions={
          answered ? (
            <>
              <HeadSearch
                value={query}
                onChange={(v) => {
                  // The search looks through the list: an open slip makes room for it.
                  if (v !== '' && view === 'return' && tab === 'customers' && open !== null) setChosen(null);
                  setQuery(v);
                }}
                label={t('containers.search')}
                small
              />
              {gear}
              {tab === 'containers' && switchedOn && read.state === 'ok' && (
                <span className="containers__add">
                  <PlusSelect
                    label={t('containers.setup.add')}
                    locked={!canWrite}
                    options={candidates.map((i) => ({ value: i.id, label: i.name, hint: `${t('containers.setup.price', { amount: `${i.currency === '' ? cur : i.currency} ${amount(i.priceMinor)}` })}${i.taxCode === null ? '' : `, ${t('containers.setup.vat', { rate: rateOf(i.taxCode) })}`}` }))}
                    onPick={addContainer}
                  />
                  {taxed !== null && (
                    <span className="containers__addSay">
                      <Stop onPress={() => untax(taxed)}>{t('containers.setup.taxed')}</Stop>
                    </span>
                  )}
                </span>
              )}
            </>
          ) : undefined
        }
      />
      <Tabs
        label={t('containers.title')}
        look="line"
        activeId={tab}
        onChange={(id) => {
          setTab(id === 'containers' ? 'containers' : 'customers');
          setOpenContainer(null);
          setStillOut(null);
          setTaxed(null);
          // A press on «Bei Kunden» shows the list, also while a slip stands open.
          show(null);
        }}
        tabs={[
          { id: 'customers', label: t('containers.tab.customers'), ...(read.state === 'ok' ? { count: customers.length } : {}) },
          { id: 'containers', label: t('containers.tab.containers'), ...(read.state === 'ok' ? { count: containers.length } : {}) },
        ]}
      >
        {body}
      </Tabs>
      {toast.toast}
    </section>
  );
}

export default Containers;
