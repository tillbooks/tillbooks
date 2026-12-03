/**
 * C02, Offerten (`/quotes`): the quote lifecycle over A10's shared document machine.
 *
 * ONE READ SERVES THE LIST. `quotes_list` answers the quotes (newest version only by default, each
 * with its frozen total, validity and derived `expired` flag); the surface groups nothing, it lists.
 * The lifecycle is a drawer of actions whose availability follows the quote's status, each a thin
 * call to a `quotes_*` verb: send (issues the O-number and mints the accept link, POSTS NOTHING),
 * accept / decline, revise (a new version), and convert (delegates to A10, still no posting).
 *
 * SEND IS HONEST ABOUT THE CLOUD TIER. The OSS core produces the local artifact and the accept link
 * and stops; `transmitted:false` surfaces as a copyable link and the "Versand ist Cloud-Funktion"
 * note, never a fake "sent".
 *
 * THE PERMISSION GATES HERE ARE A CONVENIENCE, NOT THE ENFORCEMENT (the standing Studio rule): the
 * engine is the real gate. Without the read right the list is a padlock panel, never an empty list
 * that reads as "no quotes exist".
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The quote list is the shared `DataTable` (frame overflow, sticky header, density and the five
 * states in one place), row-click driving the detail drawer; the total column is a numeric,
 * right-aligned `.t-num` cell, and the row itself is the opener (K-21, named "Offerte … öffnen").
 * The status is the shared `Status` word (K-22). The page header, the saved-view picker, the show-superseded toggle
 * and the create action are the shared `SurfaceHeader`. Both overlays (create, detail) are the
 * shared `DetailDrawer`, which adds the focus trap, Escape and the scrim the bespoke panel lacked;
 * the lifecycle actions ride its pinned footer. The per-surface CSS that duplicated the list table,
 * the header and the drawer chrome is gone; what remains is genuinely Quotes-specific: the form
 * fields and line grid, the drawer fact grid and the honest cloud-tier note.
 *
 * No `Provenance` (C3): the list read carries no actor or timestamp to source a provenance line. No
 * `ConsequenceLine` (C4): no quote verb carries an engine consequence sentence; the cloud-tier note
 * is the surface's own honest copy, not a dial capability.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { Field } from '../../components/Field';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Status, type StatusKind } from '../../components/Status';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { useAskReason } from '../../lib/useAskReason';
import { QuoteEditor } from './QuoteEditor';
import './Quotes.css';

// D00 S1's quote line payload lives with the quote form now (S5a); re-exported where its tests import it.
export { quoteLinePayload } from './QuoteEditor';

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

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

/**
 * The Status kind per quote state (K-22): the shared glyph plus the word, never a dingbat and never
 * colour alone (spec §6, WCAG 2.2). An expired quote needs attention; a declined or superseded one is
 * out of play; an accepted or converted one is done.
 */
const STATUS_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  issued: 'pending',
  sent: 'pending',
  accepted: 'success',
  converted: 'success',
  declined: 'inactive',
  superseded: 'inactive',
  expired: 'warn',
};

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
  lineTotalMinor: number;
  optional: boolean;
}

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
  const lines = Array.isArray(raw.lines)
    ? (raw.lines as Record<string, unknown>[]).map((l) => ({
        position: typeof l.position === 'number' ? l.position : 0,
        description: typeof l.description === 'string' ? l.description : '',
        lineTotalMinor: typeof l.lineTotalMinor === 'number' ? l.lineTotalMinor : 0,
        optional: l.optional === true,
      }))
    : [];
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

export function Quotes() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [quotes, setQuotes] = useState<QuoteView[]>([]);
  const [contacts, setContacts] = useState<Map<string, string>>(new Map());
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewId, setViewId] = useState('');
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  /** The quote form: `null` closed, `'new'` a new quote, otherwise the id of the draft being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<QuoteDetail | null>(null);
  /** US-C02.11: the options picked in the accept step, and the positions ticked for a convert. */
  const [accepting, setAccepting] = useState<number[] | null>(null);
  const [convertPositions, setConvertPositions] = useState<number[] | null>(null);
  const [decliningId, setDecliningId] = useState<string | null>(null);
  const [declineReason, setDeclineReason] = useState('');
  const askReason = useAskReason();
  /** The accept link is scoped to the quote that produced it, so opening another quote's drawer
      never shows a stale link that belongs to a different quote. */
  const [acceptLink, setAcceptLink] = useState<{ quoteId: string; url: string } | null>(null);

  const [orderPath, setOrderPath] = useState<'sales_order' | 'document_order'>('sales_order');
  const canWrite = can(CAP.issue);
  const canSend = can(CAP.send);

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
      const { body } = await client.call('quotes_get', { workspaceId, quoteId });
      if (!isErr(body)) setDetail(parseDetail(quoteId, body));
    },
    [client, workspaceId],
  );
  useEffect(() => {
    setDetail(null);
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
      if (body !== null && typeof body.acceptUrl === 'string') setAcceptLink({ quoteId, url: body.acceptUrl });
    },
    [write],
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

  /** Open a quote's drawer. Switching quotes drops the previous quote's accept link and write error
      so a stale link or refusal never bleeds into a different quote's context. */
  const openQuote = useCallback((quoteId: string) => {
    setOpenId((current) => {
      if (current === quoteId) return current;
      setAcceptLink(null);
      setWriteError(null);
      setDecliningId(null);
      setDeclineReason('');
      return quoteId;
    });
  }, []);

  /** Close the drawer. DetailDrawer's focus trap returns focus to the row that opened it. */
  const closeDrawer = useCallback(() => {
    setOpenId(null);
    setDecliningId(null);
    setDeclineReason('');
    setAcceptLink(null);
  }, []);

  const openCreate = useCallback(() => {
    setWriteError(null);
    setEditing('new');
  }, []);

  const errorMessage = (error: Err): string => {
    const known = [
      'validity_in_past',
      'no_lines',
      'quote_expired',
      'edit_draft_instead',
      'invalid_token',
      'illegal_transition',
      'invalid_reference',
      'already_converted',
      'unknown_position',
      'option_not_picked',
      'invalid_input',
    ];
    return refusalText(t, error, { own: 'quotes.error', known, keys: { permission_denied: 'quotes.error.permissionDenied.write' } });
  };

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('quotes.error.permissionDenied.read')} />;

  const selected = openId === null ? undefined : quotes.find((q) => q.id === openId);
  const statusLabel = (q: QuoteView) => (q.expired ? t('quotes.status.expired') : t(`quotes.status.${q.status}`));
  const statusKind = (q: QuoteView): StatusKind => (q.expired ? 'warn' : STATUS_KIND[q.status] ?? 'neutral');
  const statusChip = (q: QuoteView) => <Status kind={statusKind(q)} label={statusLabel(q)} />;
  // A contact the list did not return reads as such, never as its raw id (K-38).
  const contactName = (id: string | null) => (id === null ? '-' : contacts.get(id) ?? t('quotes.unknownContact'));

  // The list columns: text left, the total a numeric right-aligned `.t-num` cell (shared DataTable).
  const columns: DataTableColumn<QuoteView>[] = [
    {
      key: 'number',
      header: t('quotes.field.number'),
      render: (q) => (
        <>
          {q.number ?? '-'}
          {q.version > 1 && <span className="quotes-version"> v{q.version}</span>}
        </>
      ),
    },
    { key: 'contact', header: t('quotes.field.contact'), render: (q) => contactName(q.contactId) },
    { key: 'valid', header: t('quotes.field.valid_until'), render: (q) => (q.validUntil === null ? '-' : formatDate(q.validUntil)) },
    { key: 'total', header: t('quotes.field.total'), numeric: true, render: (q) => formatMoney(q.totalMinor, q.currency) },
    { key: 'status', header: t('quotes.field.status'), render: (q) => statusChip(q) },
  ];

  // The saved-view picker, the show-superseded toggle and the create action ride the SurfaceHeader.
  const headerActions = canWrite ? (
    <button type="button" className="btn btn--primary" onClick={openCreate}>
      {t('quotes.action.create')}
    </button>
  ) : undefined;

  const shownQuotes = quotes.filter((q) => {
    if (statusFilter !== null && (q.expired ? 'expired' : q.status) !== statusFilter) return false;
    const needle = search.trim().toLowerCase();
    if (needle === '') return true;
    return (q.number ?? '').toLowerCase().includes(needle) || contactName(q.contactId).toLowerCase().includes(needle);
  });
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
    {
      key: 'status',
      label: t('quotes.field.status'),
      options: Object.keys(STATUS_KIND).map((status) => ({ value: status, label: t(`quotes.status.${status}`) })),
      value: statusFilter,
      onChange: setStatusFilter,
    },
    {
      key: 'superseded',
      label: t('quotes.filter.showSuperseded'),
      options: [{ value: '1', label: t('quotes.filter.showSuperseded') }],
      value: showSuperseded ? '1' : null,
      onChange: (value) => setShowSuperseded(value !== null),
    },
  ];
  const clearFilters = () => {
    setSearch('');
    setStatusFilter(null);
    setViewId('');
    setShowSuperseded(false);
  };

  const detailActions: ReactNode[] = [];
  const shownDetail = selected !== undefined && detail?.quoteId === selected.id ? detail : null;
  const options = shownDetail?.lines.filter((l) => l.optional) ?? [];
  const convertible = shownDetail === null ? [] : convertibleOf(shownDetail);
  const ticked = convertPositions ?? convertible.map((l) => l.position);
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
    if (selected.status === 'sent' && !selected.expired) {
      detailActions.push(
        <button
          key="accept"
          type="button"
          className="btn btn--primary"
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
    if (selected.status === 'sent') {
      detailActions.push(
        <button key="decline" type="button" className="btn btn--secondary" onClick={() => setDecliningId(selected.id)}>
          {t('quotes.action.decline')}
        </button>,
      );
    }
    if (['sent', 'declined', 'expired'].includes(selected.status)) {
      detailActions.push(
        <button
          key="revise"
          type="button"
          className="btn btn--secondary"
          onClick={() => void write('quotes_revise', { quoteId: selected.id, idempotencyKey: newKey() })}
        >
          {t('quotes.action.revise')}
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
          onClick={() => void convert(selected.id, 'quotes_convert', 'invoice')}
        >
          {t('quotes.action.convert_invoice')}
        </button>,
      );
    }
    // US-A10.18: a new draft with the same lines; the way out of a converted quote (S5.2).
    if (selected.status !== 'draft') {
      detailActions.push(
        <button
          key="duplicate"
          type="button"
          className="btn btn--secondary"
          onClick={() => void write('duplicate_document', { documentId: selected.id, idempotencyKey: newKey() })}
        >
          {t('quotes.action.duplicate')}
        </button>,
      );
    }
  }

  return (
    <section className="quotes" aria-labelledby="quotes-title">
      <SurfaceHeader
        title={t('quotes.route.title')}
        titleId="quotes-title"
        count={loading || failed ? undefined : shownQuotes.length}
        help={<SurfaceHelp surface="Quotes" />}
        actions={headerActions}
      />

      {failed && <ErrorBanner message={t('quotes.error.transport')} onRetry={() => void load()} />}

      {!failed && (
        <FilterBar
          searchValue={search}
          onSearchChange={setSearch}
          searchLabel={t('quotes.search')}
          searchPlaceholder={t('quotes.search')}
          onClear={clearFilters}
          clearLabel={t('quotes.filter.clear')}
          facets={facets}
        />
      )}

      {!failed && (
        <DataTable
          columns={columns}
          rows={shownQuotes}
          rowKey={(q) => q.id}
          caption={t('quotes.route.title')}
          loading={loading}
          skeletonRows={4}
          onRowClick={(q) => openQuote(q.id)}
          rowLabel={(q) => (q.number === null ? t('quotes.rowOpenDraft') : t('quotes.rowOpen', { row: q.number }))}
          emptyState={
            <EmptyState
              title={t('quotes.empty')}
              hint={t('quotes.empty_hint')}
              action={canWrite ? { label: t('quotes.action.create'), onClick: openCreate } : undefined}
            />
          }
        />
      )}

      {editing !== null && canWrite && (
        <QuoteEditor
          quoteId={editing === 'new' ? null : editing}
          contacts={contacts}
          errorText={errorMessage}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}

      {selected !== undefined && (
        <DetailDrawer
          open
          onClose={closeDrawer}
          title={selected.number ?? t('quotes.status.draft')}
          closeLabel={t('quotes.drawer.close')}
          headerExtra={statusChip(selected)}
          footer={detailActions.length > 0 ? <>{detailActions}</> : undefined}
        >
          {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}

          <dl className="quotes-drawer-facts">
            <dt>{t('quotes.field.contact')}</dt>
            <dd>{contactName(selected.contactId)}</dd>
            <dt>{t('quotes.field.total')}</dt>
            <dd>
              <span className="t-money">{formatMoney(selected.totalMinor, selected.currency)}</span>
            </dd>
            {shownDetail !== null && shownDetail.grossMinor !== null && (
              <>
                <dt>{t('quotes.field.gross')}</dt>
                <dd>
                  <span className="t-money">{formatMoney(shownDetail.grossMinor, selected.currency)}</span>
                </dd>
              </>
            )}
            {shownDetail !== null && shownDetail.optionsTotalMinor > 0 && (
              <>
                <dt>{t('quotes.field.optionsTotal')}</dt>
                <dd>
                  <span className="t-money">{formatMoney(shownDetail.optionsTotalMinor, selected.currency)}</span>
                </dd>
              </>
            )}
            {shownDetail?.accepted != null && (
              <>
                <dt>{t('quotes.field.acceptedTotal')}</dt>
                <dd>
                  <span className="t-money">{formatMoney(shownDetail.accepted.totalMinor, selected.currency)}</span>
                </dd>
              </>
            )}
            <dt>{t('quotes.field.status')}</dt>
            <dd>{statusChip(selected)}</dd>
            {selected.validUntil !== null && (
              <>
                <dt>{t('quotes.field.valid_until')}</dt>
                <dd>{formatDate(selected.validUntil)}</dd>
              </>
            )}
          </dl>

          {accepting !== null && options.length > 0 && (
            <fieldset className="quotes-pick" aria-label={t('quotes.accept.pick')}>
              <legend>{t('quotes.accept.pick')}</legend>
              {options.map((line) => (
                <label key={line.position} className="quotes-pick-row">
                  <input
                    type="checkbox"
                    checked={accepting.includes(line.position)}
                    onChange={(e) =>
                      setAccepting(e.target.checked ? [...accepting, line.position] : accepting.filter((p) => p !== line.position))
                    }
                  />
                  <span>{line.description}</span>
                  <span className="t-money">{formatMoney(line.lineTotalMinor, selected.currency)}</span>
                </label>
              ))}
            </fieldset>
          )}

          {selected.status === 'accepted' && convertible.length > 1 && (
            <fieldset className="quotes-pick" aria-label={t('quotes.convert.positions')}>
              <legend>{t('quotes.convert.positions')}</legend>
              {convertible.map((line) => (
                <label key={line.position} className="quotes-pick-row">
                  <input
                    type="checkbox"
                    checked={ticked.includes(line.position)}
                    onChange={(e) =>
                      setConvertPositions(e.target.checked ? [...ticked, line.position].sort((a, b) => a - b) : ticked.filter((p) => p !== line.position))
                    }
                  />
                  <span>{line.description}</span>
                  <span className="t-money">{formatMoney(line.lineTotalMinor, selected.currency)}</span>
                </label>
              ))}
            </fieldset>
          )}

          {acceptLink !== null && acceptLink.quoteId === selected.id && (
            <div className="quotes-cloud-note" role="note">
              <p>{t('quotes.send.cloud_note')}</p>
              <input
                type="text"
                className="field quotes-cloud-link"
                readOnly
                value={acceptLink.url}
                aria-label={t('quotes.send.copyLink')}
                onFocus={(e) => e.target.select()}
              />
            </div>
          )}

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
    </section>
  );
}
/** The positions a convert can take (S5.1): every required line plus the picked options. */
function convertibleOf(detail: QuoteDetail): DetailLine[] {
  const picked = new Set(detail.accepted?.pickedOptions ?? []);
  return detail.lines.filter((l) => !l.optional || picked.has(l.position));
}

export default Quotes;
