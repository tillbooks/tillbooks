/**
 * C02, Offerten (`/quotes`): the quote lifecycle over A10's shared document machine.
 *
 * AN OFFER OPENS ON ITS PAGE (`/quotes/<id>`, the page of the invoice), before and after sending. Only with the old form
 * chosen (`documents.editor_layout` = classic) does a row open the drawer described below.
 *
 * ONE READ SERVES THE LIST. `quotes_list` answers the quotes (newest version only by default, each
 * with its frozen total, validity and derived `expired` flag); the surface groups nothing, it lists.
 * The lifecycle is a drawer of actions whose availability follows the quote's status, each a thin
 * call to a `quotes_*` verb: send (issues the O-number, POSTS NOTHING), accept / decline,
 * revise (a new version), and convert (delegates to A10, still no posting).
 *
 * THE ACT SAYS WHAT IT DOES. `quotes_send` numbers and freezes the quote and moves it to `sent`, but no
 * mail path for a quote exists in the engine (it always answers `transmitted: false`), so the act is
 * "Als versendet markieren" and the stored status `sent` reads "Als versendet markiert": the word on the page
 * changes, the status does not. The short message after the act follows the answer, so a future `transmitted:
 * true` reads as sent. The answer's `acceptUrl` is not shown: no page answers it.
 *
 * THE PERMISSION GATES HERE ARE A CONVENIENCE, NOT THE ENFORCEMENT (the standing Studio rule): the
 * engine is the real gate. Without the read right the list is a padlock panel, never an empty list
 * that reads as "no quotes exist".
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The quote list is the shared table list (D311: sort, funnel, widths and columns per person), as the documents have it;
 * the row itself is the opener (K-21, named "Offerte … öffnen").
 * The status is the shared `Status` word (K-22). The page header, the saved-view picker, the show-superseded toggle
 * and the create action are the shared `SurfaceHeader`. Both overlays (create, detail) are the
 * shared `DetailDrawer`, which adds the focus trap, Escape and the scrim the bespoke panel lacked;
 * the lifecycle actions ride its pinned footer: at most two buttons, the rare acts (Ablehnen, Revidieren,
 * Duplizieren) behind ⋯. The per-surface CSS that duplicated the list table,
 * the header and the drawer chrome is gone; what remains is genuinely Quotes-specific: the form
 * fields and line grid, and the drawer fact grid.
 *
 * No `Provenance` (C3): the list read carries no actor or timestamp to source a provenance line. No
 * `ConsequenceLine` (C4): no quote verb carries an engine consequence sentence here.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { PageViewMenu } from '../../components/PageViewMenu';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { Field } from '../../components/Field';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { cut, moreOf, NarrowHeads, NarrowList, SetFacets, useNoHeads, useOnLines, useTableList, type TableColumn } from '../../components/TableList';
import { DocumentNumber } from '../Documents/DocumentNumber';
import { usePref } from '../../lib/prefs';
import { SignedAmount } from '../../components/SignedAmount';
import { quoteHref } from '../../lib/addresses';
import { usePageParams } from '../../lib/addressState';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Status } from '../../components/Status';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { useAskReason } from '../../lib/useAskReason';
import { LAYOUT_PREF, useEditorLayout } from '../Documents/editorLayout';
import { toldOf } from '../Documents/page/draftTypes';
import { OFFER_KIND, offerRefusal } from '../Documents/page/offer';
import { tellWords } from '../Documents/page/tell';
import { QuoteEditor } from './QuoteEditor';
import './Quotes.css';

// D00 S1's quote line payload lives with the quote form now (S5a); re-exported where its tests import it.
export { quoteLinePayload } from './QuoteEditor';

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();
const quoteKey = (q: { id: string }): string => q.id;

export interface QuoteView {
  id: string;
  number: string | null;
  contactId: string | null;
  status: string;
  totalMinor: number;
  currency: string;
  validUntil: string | null;
  version: number;
  expired: boolean;
}

/** D235 (US-D03.16): the value of `sales_orders.quote_converts_to` in a `settings_get` answer, else the default. */
export function convertsToOf(body: unknown): 'sales_order' | 'document_order' {
  const setting = body !== null && typeof body === 'object' ? (body as { setting?: unknown }).setting : undefined;
  const value = setting !== null && typeof setting === 'object' ? (setting as { value?: unknown }).value : undefined;
  return value === 'document_order' ? 'document_order' : 'sales_order';
}

function parseQuotes(body: unknown): QuoteView[] | null {
  if (body === null || typeof body !== 'object') return null;
  const docs = (body as { documents?: unknown }).documents;
  if (!Array.isArray(docs)) return null;
  return docs
    .filter((d): d is Record<string, unknown> => d !== null && typeof d === 'object' && typeof (d as { id?: unknown }).id === 'string')
    .map((d) => ({
      id: d.id as string,
      number: typeof d.number === 'string' ? d.number : null,
      contactId: typeof d.contactId === 'string' ? d.contactId : null,
      status: typeof d.status === 'string' ? d.status : 'draft',
      totalMinor: typeof d.totalMinor === 'number' ? d.totalMinor : 0,
      currency: typeof d.currency === 'string' ? d.currency : 'CHF',
      validUntil: typeof d.validUntil === 'string' ? d.validUntil : null,
      version: typeof d.version === 'number' ? d.version : 1,
      expired: d.expired === true,
    }));
}

interface SavedView {
  id: string;
  name: string;
}

function parseViews(body: unknown): SavedView[] {
  const views = (body as { savedViews?: unknown })?.savedViews;
  if (!Array.isArray(views)) return [];
  return views
    .filter((v): v is { viewId?: string; name: string } => v !== null && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string')
    .map((v) => ({ id: (v.viewId ?? '') as string, name: v.name }))
    .filter((v) => v.id !== '');
}

function parseContacts(body: unknown): Map<string, string> {
  const contacts = (body as { contacts?: unknown })?.contacts;
  const out = new Map<string, string>();
  if (!Array.isArray(contacts)) return out;
  for (const c of contacts) {
    if (c !== null && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string') {
      const row = c as { id: string; name?: unknown };
      out.set(row.id, typeof row.name === 'string' ? row.name : row.id);
    }
  }
  return out;
}

/** One position of the open quote, as `quotes_get` answers it (US-C02.11). */
interface DetailLine {
  position: number;
  description: string;
  /** In thousandths, as stored (`quantityMilli`). */
  quantityMilli: number;
  lineTotalMinor: number;
  optional: boolean;
}

/** How long the short message after an act stays, the menu toast's own time. */
const NOTE_MS = 6000;

/** An amount in the lines and the sums: the currency stands once, at the total. */
const amountOnly = (minor: number) => formatMoney(minor, '').trim();

/** What the drawer reads beside the list row: the positions and the figures (S5.5, S5.10). */
interface QuoteDetail {
  quoteId: string;
  lines: DetailLine[];
  grossMinor: number | null;
  optionsTotalMinor: number;
  accepted: { pickedOptions: number[]; totalMinor: number; grossMinor: number | null } | null;
}

function parseDetail(quoteId: string, body: unknown): QuoteDetail | null {
  if (body === null || typeof body !== 'object') return null;
  const raw = body as { lines?: unknown; figures?: Record<string, unknown> };
  // An answer without positions is no quote without positions: it was not read.
  if (!Array.isArray(raw.lines)) return null;
  const lines = (raw.lines as Record<string, unknown>[]).map((l) => ({
    position: typeof l.position === 'number' ? l.position : 0,
    description: typeof l.description === 'string' ? l.description : '',
    quantityMilli: typeof l.quantityMilli === 'number' ? l.quantityMilli : 1000,
    lineTotalMinor: typeof l.lineTotalMinor === 'number' ? l.lineTotalMinor : 0,
    optional: l.optional === true,
  }));
  const f = raw.figures ?? {};
  const acc = f.accepted as { pickedOptions?: unknown; totalMinor?: unknown; grossMinor?: unknown } | undefined;
  return {
    quoteId,
    lines,
    grossMinor: typeof f.offeredGrossMinor === 'number' ? f.offeredGrossMinor : null,
    optionsTotalMinor: typeof f.optionsTotalMinor === 'number' ? f.optionsTotalMinor : 0,
    accepted:
      acc === undefined
        ? null
        : {
            pickedOptions: Array.isArray(acc.pickedOptions) ? (acc.pickedOptions as number[]) : [],
            totalMinor: typeof acc.totalMinor === 'number' ? acc.totalMinor : 0,
            grossMinor: typeof acc.grossMinor === 'number' ? acc.grossMinor : null,
          },
  };
}

/** The gear of the list: where an offer is written, on the page or in the form over the list. */
/** The last day an offer holds. On two lines no column's head says what day it is. */
function ValidUntil({ day }: { day: string | null }) {
  const t = useT();
  const lines = useOnLines();
  if (day === null) return null;
  return <>{lines ? t('quotes.field.until', { day: formatDate(day) }) : formatDate(day)}</>;
}

/** The head says «Netto»; on a phone, where none stands, the row does, as in Belege. */
function NetTotal({ offer }: { offer: QuoteView }) {
  const t = useT();
  return (
    <>
      {useNoHeads() && <span className="documents-net">{t('document.net')} </span>}
      <SignedAmount minor={offer.totalMinor} currency={offer.currency} plus={false} spaced />
    </>
  );
}

/** A draft, and what is over: read a step quieter, as in Belege. The word still names the state. */
const DIM_STATES = new Set(['draft', 'cancelled', 'declined', 'expired', 'superseded']);
const LIST_PREFS = [LAYOUT_PREF];

export function Quotes() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [quotes, setQuotes] = useState<QuoteView[]>([]);
  const [contacts, setContacts] = useState<Map<string, string>>(new Map());
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewId, setViewId] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [search, setSearch] = useState('');
  /** The verb stopped at its ceiling: the list says that there are more. */
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  /** The quote form: `null` closed, `'new'` a new quote, otherwise the id of the draft being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<QuoteDetail | null>(null);
  /** The open quote's positions could not be read; `error` is the engine's refusal, absent for an unusable answer. */
  const [detailFailed, setDetailFailed] = useState<{ error?: Err } | null>(null);
  /** The latest read of the open quote: a new object per read, so a late answer for another one is dropped. */
  const detailRead = useRef<object | null>(null);
  /** US-C02.11: the options picked in the accept step, and the positions ticked for a convert. */
  const [accepting, setAccepting] = useState<number[] | null>(null);
  const [convertPositions, setConvertPositions] = useState<number[] | null>(null);
  const [decliningId, setDecliningId] = useState<string | null>(null);
  const [declineReason, setDeclineReason] = useState('');
  const askReason = useAskReason();
  /** The short message after the send act, or a save that moved a price, at the edge of the screen; it goes by itself. */
  const [sentNote, setSentNote] = useState<string | null>(null);
  useEffect(() => {
    if (sentNote === null) return;
    const timer = window.setTimeout(() => setSentNote(null), NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [sentNote]);

  const [orderPath, setOrderPath] = useState<'sales_order' | 'document_order'>('sales_order');
  const canWrite = can(CAP.issue);
  const canSend = can(CAP.send);

  // `documents.editor_layout`: the page an invoice is written on, or the form that lies over this list.
  const layout = useEditorLayout(workspaceId);
  const onPage = layout !== 'classic';
  const navigate = useNavigate();
  const location = useLocation();
  // The page leads back here: to the quote it sent, or to the form the person chose instead of it.
  const [params, setParams] = usePageParams();
  const asked = { open: params.get('open'), edit: params.get('edit') };
  const [came, setCame] = useState<{ id: string; edit: boolean; wide: boolean } | null>(null);
  const [unknown, setUnknown] = useState(false);
  useEffect(() => {
    if (asked.open === null && asked.edit === null) return;
    setUnknown(false);
    if (asked.edit === 'new') setEditing('new');
    else setCame({ id: asked.edit ?? asked.open ?? '', edit: asked.edit !== null, wide: showSuperseded });
    const sent = (location.state as { sent?: { number: string; transmitted: boolean } } | null)?.sent;
    if (asked.open !== null && sent !== undefined) setSentNote(t(sent.transmitted ? 'quotes.send.transmitted' : 'quotes.send.marked', { number: sent.number }).trim());
    setParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked.open, asked.edit]);
  // Where an address names an offer, it is opened as soon as the list is there: a draft in its form for who may write,
  // every other in the panel. A replaced version is not in the list as it opens, so that is looked for, too.
  useEffect(() => {
    if (came === null || loading || failed || denied || layout === null) return;
    const found = quotes.find((q) => q.id === came.id);
    if (found === undefined && !showSuperseded) return setShowSuperseded(true);
    setCame(null);
    if (found === undefined) {
      setShowSuperseded(came.wide);
      setUnknown(true);
    } else if (came.edit && canWrite && found.status === 'draft') setEditing(found.id);
    else if (onPage) navigate(quoteHref(found.id), { replace: true, state: location.state });
    else setOpenId(found.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [came, loading, failed, denied, quotes, layout]);

  useEffect(() => {
    if (openId !== null || editing !== null) setUnknown(false);
  }, [openId, editing]);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, savedViews, contactList, convertsTo] = await Promise.all([
      client.call('quotes_list', {
        workspaceId,
        ...(viewId === '' ? {} : { savedViewId: viewId }),
        ...(showSuperseded ? { includeSuperseded: true } : {}),
      }),
      client.call('list_saved_views', { workspaceId, entityKind: 'quote' }),
      client.call('list_contacts', { workspaceId }),
      client.call('settings_get', { workspaceId, key: 'sales_orders.quote_converts_to' }),
    ]);
    // D235 (US-D03.16): which order the one "In Auftrag umwandeln" makes; a refused read keeps the default.
    setOrderPath(convertsToOf(convertsTo.body));
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseQuotes(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setQuotes(parsed);
    setTruncated((listed.body as { truncated?: unknown }).truncated === true);
    if (!isErr(savedViews.body)) setViews(parseViews(savedViews.body));
    if (!isErr(contactList.body)) setContacts(parseContacts(contactList.body));
    setLoading(false);
  }, [client, workspaceId, viewId, showSuperseded]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Run a write, surface the engine's own refusal, and re-read on success. */
  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      setSentNote(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return null;
      }
      await load();
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load],
  );

  // The open quote's positions and figures (US-C02.11): read when the drawer opens and after a write.
  const loadDetail = useCallback(
    async (quoteId: string) => {
      if (workspaceId === null) return;
      const read = {};
      detailRead.current = read;
      setDetailFailed(null);
      const { body } = await client.call('quotes_get', { workspaceId, quoteId });
      if (detailRead.current !== read) return;
      const parsed = isErr(body) ? null : parseDetail(quoteId, body);
      setDetail(parsed);
      if (parsed === null) setDetailFailed(isErr(body) ? { error: body } : {});
    },
    [client, workspaceId],
  );
  useEffect(() => {
    detailRead.current = null;
    setDetail(null);
    setDetailFailed(null);
    setAccepting(null);
    setConvertPositions(null);
    if (openId !== null) void loadDetail(openId);
  }, [openId, loadDetail, quotes]);

  /** Convert to a target; a ticked subset of the convertible positions travels as `positions`. */
  const convert = useCallback(
    (quoteId: string, action: 'quotes_convert' | 'sales_order_from_quote', to?: 'order' | 'invoice') => {
      const convertible = detail?.quoteId === quoteId ? convertibleOf(detail) : [];
      const subset =
        convertPositions !== null && convertPositions.length !== convertible.length ? { positions: convertPositions } : {};
      return write(action, { quoteId, ...(to === undefined ? {} : { to }), ...subset, idempotencyKey: newKey() });
    },
    [write, detail, convertPositions],
  );

  const send = useCallback(
    async (quoteId: string) => {
      const body = await write('quotes_send', { quoteId, idempotencyKey: newKey() });
      if (body === null) return;
      const number = (body.document as { number?: unknown } | undefined)?.number;
      const key = body.transmitted === true ? 'quotes.send.transmitted' : 'quotes.send.marked';
      setSentNote(t(key, { number: typeof number === 'string' ? number : '' }).trim());
    },
    [write, t],
  );

  const doDecline = useCallback(
    async (quoteId: string) => {
      const body = await write('quotes_decline', {
        quoteId,
        ...(declineReason.trim() === '' ? {} : { declineReason: declineReason.trim() }),
        idempotencyKey: newKey(),
      });
      if (body !== null) {
        setDecliningId(null);
        setDeclineReason('');
      }
    },
    [write, declineReason],
  );

  /** Open a quote's drawer. Switching quotes drops the previous quote's confirmation and write error
      so a stale note or refusal never bleeds into a different quote's context. */
  const openQuote = useCallback((quoteId: string) => {
    // An offer has its page, the draft and what comes after it; the panel is what «Bisherig» keeps.
    if (onPage) return navigate(quoteHref(quoteId));
    setOpenId((current) => {
      if (current === quoteId) return current;
      setSentNote(null);
      setWriteError(null);
      setDecliningId(null);
      setDeclineReason('');
      return quoteId;
    });
  }, [navigate, onPage]);

  /** Close the drawer. DetailDrawer's focus trap returns focus to the row that opened it. */
  const closeDrawer = useCallback(() => {
    setOpenId(null);
    setDecliningId(null);
    setDeclineReason('');
  }, []);

  const openCreate = useCallback(() => {
    if (onPage) return navigate('/quotes/new');
    setWriteError(null);
    setEditing('new');
  }, [navigate, onPage]);

  const errorMessage = (error: Err): string => offerRefusal(t, error);

  const statusLabel = useCallback((q: QuoteView) => (q.expired ? t('quotes.status.expired') : t(`quotes.status.${q.status}`)), [t]);
  const statusChip = useCallback((q: QuoteView) => <Status kind={q.expired ? 'warn' : (OFFER_KIND[q.status] ?? 'neutral')} label={statusLabel(q)} />, [statusLabel]);
  // A contact the list did not return reads as such, never as its raw id (K-38).
  const contactName = useCallback((id: string | null) => (id === null ? '' : (contacts.get(id) ?? t('quotes.unknownContact'))), [contacts, t]);
  const columns = useMemo<TableColumn<QuoteView>[]>(
    () => [
      {
        key: 'number',
        header: t('quotes.field.number'),
        blankLabel: t('document.draftNumber'),
        name: true,
        render: (q) => (
          <>
            <DocumentNumber number={q.number} type="quote" />
            {q.version > 1 && <span className="quotes-version"> v{q.version}</span>}
          </>
        ),
      },
      { key: 'customer', header: t('document.column.customer'), name: true, fill: true, value: (q) => contactName(q.contactId) },
      { key: 'validUntil', header: t('quotes.field.valid_until'), kind: 'date', render: (q) => (q.validUntil === null ? null : <ValidUntil day={q.validUntil} />) },
      { key: 'total', header: t('quotes.field.net'), kind: 'amount', value: (q) => ({ minor: q.totalMinor, currency: q.currency }), render: (q) => <NetTotal offer={q} /> },
      { key: 'status', header: t('quotes.field.status'), kind: 'status', value: statusLabel, render: statusChip },
    ],
    [t, contactName, statusLabel, statusChip],
  );
  const needle = search.trim().toLowerCase();
  const [heads] = usePref<string>('tables.header_filter');
  const state = heads === 'off' ? statusFilter : null;
  const keep = useCallback((q: QuoteView) => (state === null || (q.expired ? 'expired' : q.status) === state) && (needle === '' || `${q.number ?? ''} ${contactName(q.contactId)}`.toLowerCase().includes(needle)), [needle, contactName, state]);
  const loads = useMemo(() => cut({ truncated }), [truncated]);
  const list = useTableList<QuoteView>({ id: 'quotes', columns, rows: quotes, rowKey: quoteKey, loads, keep });

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('quotes.error.permissionDenied.read')} />;

  const selected = openId === null ? undefined : quotes.find((q) => q.id === openId);
  // The saved-view picker, the show-superseded toggle and the create action ride the SurfaceHeader.
  const headerActions = (
    <>
      <PageViewMenu keys={LIST_PREFS} allHref="/my-settings?area=documents" />
      {canWrite && (
        <button type="button" className="btn btn--primary" onClick={openCreate}>
          {t('quotes.action.create')}
        </button>
      )}
    </>
  );

  const facets: FilterFacet[] = [
    ...(views.length > 0
      ? [
          {
            key: 'view',
            label: t('quotes.savedView'),
            options: views.map((view) => ({ value: view.id, label: view.name })),
            value: viewId === '' ? null : viewId,
            onChange: (value: string | null) => setViewId(value ?? ''),
          } satisfies FilterFacet,
        ]
      : []),
    // The state has its funnel in the head; without funnels it is chosen here.
    ...(list.view.enabled
      ? []
      : [
          {
            key: 'status',
            label: t('quotes.field.status'),
            options: Object.keys(OFFER_KIND).map((status) => ({ value: status, label: t(`quotes.status.${status}`) })),
            value: state,
            onChange: setStatusFilter,
          } satisfies FilterFacet,
        ]),
    {
      key: 'superseded',
      label: t('quotes.filter.showSuperseded'),
      options: [{ value: '1', label: t('quotes.filter.showSuperseded') }],
      value: showSuperseded ? '1' : null,
      onChange: (value) => setShowSuperseded(value !== null),
    },
  ];
  const more = list.view.enabled ? moreOf(facets) : [];
  // A saved view filters in the engine, so it counts too: only an unfiltered empty list has no quotes.
  const facetSet = viewId !== '' || state !== null;
  const clearLabel = t(facetSet || showSuperseded ? 'quotes.filter.clear' : 'quotes.filter.clearSearch');
  const clearFilters = () => {
    setSearch('');
    setStatusFilter(null);
    setViewId('');
    setShowSuperseded(false);
  };

  const shownDetail = selected !== undefined && detail?.quoteId === selected.id ? detail : null;
  // Until the positions are read nobody knows whether the quote has options or what it comes to: no sum stands, and no
  // act that takes the positions along (accept, convert) runs.
  const unread = shownDetail === null;
  const options = shownDetail?.lines.filter((l) => l.optional) ?? [];
  const convertible = shownDetail === null ? [] : convertibleOf(shownDetail);
  const ticked = convertPositions ?? convertible.map((l) => l.position);

  // The footer: the state's own acts as buttons, the main one last (DetailDrawer: primary at the right edge), and the
  // rare ones behind ⋯. A state with rare acts only shows the first of them as its button, never a lone ⋯.
  const detailActions: ReactNode[] = [];
  const rareActs: OverflowMenuItem[] = [];
  if (selected !== undefined && canWrite) {
    if (selected.status === 'draft') {
      detailActions.push(
        <button key="edit" type="button" className="btn btn--secondary" onClick={() => setEditing(selected.id)}>
          {t('quotes.action.edit')}
        </button>,
      );
    }
    if (selected.status === 'draft' && canSend) {
      detailActions.push(
        <button key="send" type="button" className="btn btn--primary" onClick={() => void send(selected.id)}>
          {t('quotes.action.send')}
        </button>,
      );
    }
    if (selected.status === 'accepted') {
      detailActions.push(
        // D235 (US-D03.16, use-two-orders): ONE "In Auftrag umwandeln". `sales_orders.quote_converts_to` names the
        // path: the D03 order that ships and bills (default), or the A10 order document. Over MCP both verbs stay.
        <button
          key="convert-order"
          type="button"
          className="btn btn--secondary"
          disabled={unread}
          onClick={() =>
            void (orderPath === 'document_order' ? convert(selected.id, 'quotes_convert', 'order') : convert(selected.id, 'sales_order_from_quote'))
          }
        >
          {t('quotes.action.convert_order')}
        </button>,
        <button
          key="convert-invoice"
          type="button"
          className="btn btn--primary"
          disabled={unread}
          onClick={() => void convert(selected.id, 'quotes_convert', 'invoice')}
        >
          {t('quotes.action.convert_invoice')}
        </button>,
      );
    }
    if (selected.status === 'sent' && !selected.expired) {
      detailActions.push(
        <button
          key="accept"
          type="button"
          className="btn btn--primary"
          disabled={unread}
          onClick={() =>
            // US-C02.11: a quote with options asks which ones the customer takes before accepting.
            options.length > 0 && accepting === null
              ? setAccepting([])
              : void write('quotes_accept', {
                  quoteId: selected.id,
                  actor: 'Studio',
                  ...(accepting === null ? {} : { pickedOptions: accepting }),
                  idempotencyKey: newKey(),
                })
          }
        >
          {t('quotes.action.mark_accepted')}
        </button>,
      );
    }
    if (['sent', 'declined', 'expired'].includes(selected.status)) {
      rareActs.push({
        key: 'revise',
        label: t('quotes.action.revise'),
        onSelect: () => void write('quotes_revise', { quoteId: selected.id, idempotencyKey: newKey() }),
      });
    }
    // US-A10.18: a new draft with the same lines; the way out of a converted quote (S5.2).
    if (selected.status !== 'draft') {
      rareActs.push({
        key: 'duplicate',
        label: t('quotes.action.duplicate'),
        onSelect: () => void write('duplicate_document', { documentId: selected.id, idempotencyKey: newKey() }),
      });
    }
    if (selected.status === 'sent') {
      rareActs.push({ key: 'decline', label: t('quotes.action.decline'), onSelect: () => setDecliningId(selected.id) });
    }
  }
  if (detailActions.length === 0 && rareActs.length > 0) {
    const act = rareActs.shift() as OverflowMenuItem;
    detailActions.push(
      <button key={act.key} type="button" className="btn btn--secondary" onClick={act.onSelect}>
        {act.label}
      </button>,
    );
  }

  // The open quote's positions. A step that asks for a choice (US-C02.11) puts its ticks on these same lines, so no
  // line stands on the page twice.
  const picking: 'options' | 'positions' | null =
    selected === undefined
      ? null
      : accepting !== null && options.length > 0
        ? 'options'
        : canWrite && selected.status === 'accepted' && convertible.length > 1
          ? 'positions'
          : null;
  const pickable = new Set((picking === 'options' ? options : picking === 'positions' ? convertible : []).map((l) => l.position));
  const picked = new Set(picking === 'options' ? accepting : ticked);
  const togglePick = (position: number, on: boolean) => {
    const next = on ? [...picked, position].sort((a, b) => a - b) : [...picked].filter((p) => p !== position);
    if (picking === 'options') setAccepting(next);
    else setConvertPositions(next);
  };
  const lineColumns: DataTableColumn<DetailLine>[] = [
    {
      key: 'description',
      name: true,
      header: t('quotes.field.lineDesc'),
      render: (line) => {
        const text = (
          <span>
            {line.description}
            {line.optional && <span className="quotes-version"> {t('quotes.field.optional')}</span>}
          </span>
        );
        if (!pickable.has(line.position)) return text;
        return (
          <label className="quotes-pick-row">
            <input type="checkbox" checked={picked.has(line.position)} onChange={(e) => togglePick(line.position, e.target.checked)} />
            {text}
          </label>
        );
      },
    },
    { key: 'quantity', header: t('quotes.field.lineQty'), numeric: true, render: (line) => String(line.quantityMilli / 1000) },
    { key: 'amount', header: t('quotes.field.lineAmount'), numeric: true, render: (line) => amountOnly(line.lineTotalMinor) },
  ];
  // The sums under the lines: net and VAT only where the quote carries VAT, the figure to pay last and strongest.
  const grossMinor = shownDetail?.grossMinor ?? null;
  const vatMinor = selected === undefined || grossMinor === null ? 0 : grossMinor - selected.totalMinor;
  const acceptedMinor = shownDetail?.accepted == null ? null : (shownDetail.accepted.grossMinor ?? shownDetail.accepted.totalMinor);
  const sums: { key: string; label: string; minor: number }[] =
    selected === undefined || shownDetail === null
      ? []
      : [
          ...(shownDetail.optionsTotalMinor > 0
            ? [{ key: 'options', label: t('quotes.field.optionsTotal'), minor: shownDetail.optionsTotalMinor }]
            : []),
          ...(vatMinor !== 0
            ? [
                { key: 'net', label: t('quotes.field.net'), minor: selected.totalMinor },
                { key: 'vat', label: t('quotes.field.vat'), minor: vatMinor },
              ]
            : []),
          { key: 'total', label: t(vatMinor !== 0 ? 'quotes.field.gross' : 'quotes.field.total'), minor: grossMinor ?? selected.totalMinor },
          // Only where the customer took options, so the accepted figure is another one than the offered.
          ...(acceptedMinor !== null && acceptedMinor !== (grossMinor ?? selected.totalMinor)
            ? [{ key: 'accepted', label: t('quotes.field.acceptedTotal'), minor: acceptedMinor }]
            : []),
        ];

  return (
    <section className="quotes" aria-labelledby="quotes-title">
      <SurfaceHeader
        title={t('quotes.route.title')}
        titleId="quotes-title"
        {...(loading || failed ? {} : list.count)}
        help={<SurfaceHelp surface="Quotes" />}
        actions={headerActions}
      />

      {failed && <ErrorBanner message={t('quotes.error.transport')} onRetry={() => void load()} />}
      {unknown && <ErrorBanner message={t('quotes.error.notFound')} />}

      {!failed && (
        <FilterBar
          searchValue={search}
          onSearchChange={setSearch}
          searchLabel={t('quotes.search')}
          searchPlaceholder={t('quotes.search')}
          // A view of the engine without an offer: the empty state holds the one way back.
          {...(facetSet && !loading && quotes.length === 0 ? {} : { onClear: clearFilters, clearLabel })}
          active={search.trim() !== '' || (!list.view.enabled && facets.some((f) => f.value !== null))}
          facets={list.view.enabled ? [] : facets}
        >
          <NarrowHeads view={list.view} more={more} />
          {list.view.enabled && <SetFacets facets={facets} />}
        </FilterBar>
      )}

      {!failed && (
        <NarrowList view={list.view} more={more}>
          <DataTable
            list={list}
            moreFilters={more}
            caption={t('quotes.route.title')}
            loading={loading}
            skeletonRows={4}
            onRowClick={(q) => openQuote(q.id)}
            rowClassName={(q) => (q.expired || DIM_STATES.has(q.status) ? 'quotes-row--dim' : undefined)}
            rowLabel={(q) => (q.number === null ? t('quotes.rowOpenDraft') : t('quotes.rowOpen', { row: q.number }))}
            emptyState={
              facetSet ? (
                <EmptyState
                  title={t('quotes.noMatch')}
                  hint={t('quotes.noMatchHint')}
                  filtered={{ onClear: clearFilters, clearLabel }}
                />
              ) : (
                <EmptyState
                  title={t('quotes.empty')}
                  hint=""
                  action={canWrite ? { label: t('quotes.action.create'), onClick: openCreate } : undefined}
                />
              )
            }
          />
        </NarrowList>
      )}

      {selected !== undefined && (
        <DetailDrawer
          open
          onClose={closeDrawer}
          trapActive={editing === null}
          title={selected.number ?? t('quotes.drawer.draftTitle')}
          closeLabel={t('quotes.drawer.close')}
          headerExtra={statusChip(selected)}
          footer={
            detailActions.length > 0 ? (
              <>
                {rareActs.length > 0 && (
                  <span className="quotes-more">
                    <OverflowMenu label={t('quotes.action.more', { row: selected.number ?? t('quotes.drawer.draftTitle') })} items={rareActs} />
                  </span>
                )}
                {detailActions}
              </>
            ) : undefined
          }
        >
          {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
          <dl className="quotes-drawer-facts">
            <div>
              <dt>{t('quotes.field.contact')}</dt>
              <dd>{contactName(selected.contactId)}</dd>
            </div>
            {selected.validUntil !== null && (
              <div>
                <dt>{t('quotes.field.valid_until')}</dt>
                <dd>{formatDate(selected.validUntil)}</dd>
              </div>
            )}
          </dl>

          <div
            className="quotes-lines-table"
            {...(picking === null
              ? {}
              : { role: 'group', 'aria-label': t(picking === 'options' ? 'quotes.accept.pick' : 'quotes.convert.positions') })}
          >
            {picking !== null && (
              <h3 className="quotes-pick-title">{t(picking === 'options' ? 'quotes.accept.pick' : 'quotes.convert.positions')}</h3>
            )}
            {detailFailed !== null ? (
              <ErrorBanner context="read" error={detailFailed.error} onRetry={() => void loadDetail(selected.id)} />
            ) : shownDetail === null ? (
              <Skeleton />
            ) : (
              <>
                <DataTable columns={lineColumns} rows={shownDetail.lines} rowKey={(l) => String(l.position)} caption={t('quotes.field.lines')} />
                <dl className="quotes-sums">
                  {sums.map((sum) => (
                    <div key={sum.key} data-sum={sum.key}>
                      <dt>{sum.label}</dt>
                      <dd className="t-money">{sum.key === 'total' ? formatMoney(sum.minor, selected.currency) : amountOnly(sum.minor)}</dd>
                    </div>
                  ))}
                </dl>
              </>
            )}
          </div>

          {decliningId === selected.id && (
            <form
              className="quotes-decline-form form-line"
              aria-label={t('quotes.action.decline')}
              onSubmit={(e) => {
                e.preventDefault();
                void doDecline(selected.id);
              }}
            >
              {/* D204: no reason needed; the optional note shows only when the workspace asks for one. */}
              {askReason && (
                <Field label={t('quotes.decline.reason')}>
                  <input
                    type="text"
                    className="field"
                    value={declineReason}
                    onChange={(e) => setDeclineReason(e.target.value)}
                  />
                </Field>
              )}
              {/* The drawer's footer holds the view's one primary; this inline confirm is secondary. */}
              <div className="quotes-form-actions">
                <button type="submit" className="btn btn--secondary btn--sm">
                  {t('quotes.action.decline')}
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDecliningId(null)}>
                  {t('quotes.editor.discard')}
                </button>
              </div>
            </form>
          )}
        </DetailDrawer>
      )}

      {/* After the quote's own panel, so the form lies over it: same place, same height. */}
      {editing !== null && canWrite && (
        <QuoteEditor
          quoteId={editing === 'new' ? null : editing}
          contacts={contacts}
          errorText={errorMessage}
          onClose={() => setEditing(null)}
          onSaved={(answer) => {
            setEditing(null);
            // Another customer, or none, can move a price from a list: the form showed the old one, so the save says it.
            const words = tellWords(t, toldOf(answer), editing === 'new', (unit) => (typeof unit === 'string' ? unit : ''));
            setSentNote(words.length > 0 ? words.join(' ') : null);
            void load();
          }}
        />
      )}

      {sentNote !== null && (
        <div className="rail-undo-toast quotes-note" role="status" data-beside-panel={selected !== undefined || undefined}>
          <span>{sentNote}</span>
        </div>
      )}
    </section>
  );
}
/** The positions a convert can take (S5.1): every required line plus the picked options. */
function convertibleOf(detail: QuoteDetail): DetailLine[] {
  const picked = new Set(detail.accepted?.pickedOptions ?? []);
  return detail.lines.filter((l) => !l.optional || picked.has(l.position));
}

export default Quotes;
