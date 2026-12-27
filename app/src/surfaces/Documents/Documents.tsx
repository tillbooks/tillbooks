/**
 * S1, the Documents list (`/documents`): find, filter, and open any Beleg; start a new one.
 *
 * One unified list for all four types (A10's own surface: no separate /invoices route). Type tabs
 * drive a `?type=` filter that is URL-addressable so an agent-cited link lands on the same view. Status
 * is a WORD-ONLY chip (D19/U4), never colour alone; "überfällig" is a derived, dimmer second word
 * (INV-4), never a stored P7 status. Destructive row actions (Löschen a draft, Stornieren a posted
 * document) live one level down in the per-row overflow (D15/C2) behind a confirm.
 *
 * D118 B2: the hand-rolled `<table>` and its five states are the shared DataTable now, and the page
 * header is the shared SurfaceHeader. D187 Listen A: the type is a FilterBar facet (a chip while set,
 * under "+ Filter" while not) that still drives the `?type=` URL, and the one destructive row verb is the
 * DataTable's `rowActions`. The row opens the
 * document through `rowHref` (K-21), the number in the ink at 500 (K-12), and the status is the shared
 * Status word (K-22). Money renders VERBATIM from `list_documents`: the transaction total, and the
 * engine's own base-currency total where a posting stamped one. The client sums and rounds nothing.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable } from '../../components/DataTable';
import { PageViewMenu } from '../../components/PageViewMenu';
import { cut, moreOf, NarrowHeads, NarrowList, SetFacets, useNoHeads, useTableList, type TableColumn } from '../../components/TableList';
import { DocumentNumber } from './DocumentNumber';
import { LAYOUT_PREF } from './editorLayout';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied } from '../../components/states';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { SignedAmount } from '../../components/SignedAmount';
import { Status } from '../../components/Status';
import { useCan, CAP } from '../../lib/capabilities';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import {
  DOCUMENT_TYPES,
  documentActions,
  documentStatusKind,
  idemKey,
  postedBaseFigures,
  totalIsNet,
  statusKey,
  typeKey,
  type DocumentAction,
  type DocumentDto,
  type DocumentType,
} from './model';
import { OFFER_KIND } from './page/offer';
import { bookToday } from '../../lib/bookDay';
import { documentHref } from '../../lib/addresses';

interface Contact {
  id: string;
  name: string;
}

const documentKey = (doc: { id: string }): string => doc.id;
/** An offer has the words and the sign of its own list and page here too. */
/** An offer whose last day is over reads so before the night's run has written it. */
const offerState = (doc: Pick<DocumentDto, 'status' | 'expired'>): string => (doc.expired === true ? 'expired' : doc.status);
const stateKey = (doc: Pick<DocumentDto, 'type' | 'status' | 'expired'>): string => (doc.type === 'quote' ? `quotes.status.${offerState(doc)}` : statusKey(doc.status));
/** The gear of the list, as the offers have it: where a document is written, and the list's columns. */
const LIST_PREFS = [LAYOUT_PREF];
const NO_FACETS: FilterFacet[] = [];

type TypeFilter = DocumentType | 'all';

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** INV-4: overdue is derived at read time (due date passed, not settled/cancelled), never stored. */
function isOverdue(doc: DocumentDto): boolean {
  const due = doc.effectiveDueDate ?? doc.dueDate;
  if (due === null) return false;
  if (doc.status === 'settled' || doc.status === 'cancelled' || doc.status === 'draft') return false;
  return due < bookToday();
}

/** The terminal states that carry no money forward; the row reads a step quieter (a lightness cue,
 *  never colour alone: the status WORD still names the state). Draft is the pre-issue state. */
const VOID_STATES = new Set(['cancelled', 'declined', 'expired', 'superseded']);

export function Documents() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const [params, setParams] = usePageParams();
  /**
   * THE PADLOCK (A24, F5 retrofit). Creating, editing and every list-reachable transition of a
   * document gates on `issue` (the engine's rule for `transition_document` reads the target and
   * demands `send` only for `to: 'sent'`, which no LIST affordance offers). Affordances are ABSENT
   * without it; `useCan` fails open while `whoami` is unresolved, because the engine decides.
   */
  const canIssue = useCan(CAP.issue);

  const typeFilter = (params.get('type') as TypeFilter) ?? 'all';

  const [search, setSearch] = useState('');
  const [documents, setDocuments] = useState<DocumentDto[]>([]);
  // D34: the engine caps the list at a documented ceiling and flags truncation; that flag must reach
  // the user (a capped list that looks complete is a silent lie).
  const [truncation, setTruncation] = useState<{ total: number; ceiling: number } | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);
  const [rowError, setRowError] = useState<Err | null>(null);
  const [confirm, setConfirm] = useState<{ doc: DocumentDto; action: DocumentAction } | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setDenied(false);

    const [docsResp, contactsResp] = await Promise.all([
      client.call('list_documents', {
        workspaceId,
        type: typeFilter === 'all' ? undefined : typeFilter,
      }),
      client.call('list_contacts', { workspaceId, includeArchived: true }),
    ]);

    if (isErr(docsResp.body)) {
      if (docsResp.body.error === 'permission_denied' || docsResp.status === 403) setDenied(true);
      else setError(docsResp.body);
      setLoading(false);
      return;
    }
    const docs = asArray<DocumentDto>(docsResp.body.documents);
    setDocuments(docs);
    const body = docsResp.body as Record<string, unknown>;
    setTruncation(
      body.truncated === true
        ? {
            total: typeof body.total === 'number' ? body.total : docs.length,
            ceiling: typeof body.ceiling === 'number' ? body.ceiling : docs.length,
          }
        : null,
    );
    if (!isErr(contactsResp.body)) setContacts(asArray<Contact>(contactsResp.body.contacts));
    setLoading(false);
  }, [client, workspaceId, typeFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const contactName = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of contacts) map.set(c.id, c.name);
    return (id: string | null) => (id !== null ? (map.get(id) ?? id) : '');
  }, [contacts]);

  function setType(next: TypeFilter) {
    const p = new URLSearchParams(params);
    if (next === 'all') p.delete('type');
    else p.set('type', next);
    setParams(p);
  }

  async function runConfirm() {
    if (confirm === null || workspaceId === null) return;
    const { doc } = confirm;
    setRowError(null);
    const resp = await client.call('transition_document', {
      workspaceId,
      documentId: doc.id,
      to: 'cancelled',
      idempotencyKey: idemKey('doc-cancel'),
    });
    setConfirm(null);
    if (isErr(resp.body)) setRowError(resp.body);
    else void load();
  }

  const columns = useMemo<TableColumn<DocumentDto>[]>(
    () => [
      {
        key: 'number',
        header: t('document.column.number'),
        blankLabel: t('document.draftNumber'),
        name: true,
        // The row header, and the row's opener through DataTable's `rowHref` (K-21): a real link in
        // the text ink at 500 (K-12), never the accent on every row, and the whole row follows it.
        render: (doc) => <DocumentNumber number={doc.number} type={doc.type} />,
      },
      // The number's prefix names the kind already (R, O, AB): it goes before the names are crowded.
      { key: 'type', header: t('document.column.type'), kind: 'category', value: (doc) => t(typeKey(doc.type)) },
      { key: 'customer', header: t('document.column.customer'), name: true, fill: true, value: (doc) => contactName(doc.contactId) },
      { key: 'issueDate', header: t('document.column.date'), kind: 'date', render: (doc) => (doc.issueDate === null ? null : <DayCell day={doc.issueDate} />) },
      {
        key: 'total',
        header: t('document.column.total'),
        kind: 'amount',
        value: (doc) => ({ minor: doc.totalMinor, currency: doc.currency }),
        render: (doc) => <TotalCell doc={doc} />,
      },
      { key: 'status', header: t('document.column.status'), kind: 'status', value: (doc) => t(stateKey(doc)), render: (doc) => <StatusCell doc={doc} /> },
    ],
    [t, contactName],
  );
  const needle = search.trim().toLowerCase();
  const keep = useCallback((doc: DocumentDto) => needle === '' || `${doc.number ?? ''} ${contactName(doc.contactId)}`.toLowerCase().includes(needle), [needle, contactName]);
  const loads = useMemo(() => cut({ truncated: truncation !== null, total: truncation?.total ?? null }), [truncation]);
  const list = useTableList<DocumentDto>({ id: 'documents', columns, rows: documents, rowKey: documentKey, loads, keep });

  // A link that names a kind shows that kind, whatever the head's own funnel still holds from last time.
  const { setFilter } = list.view;
  useEffect(() => {
    if (typeFilter !== 'all') setFilter('type', '');
  }, [typeFilter, setFilter]);

  if (workspaceId === null) {
    return (
      <div className="documents">
        <SurfaceHeader title={t('document.title')} help={<SurfaceHelp surface="Documents" />} />
        <NoWorkspaceState body={t('document.noWorkspaceHint')} />
      </div>
    );
  }

  if (denied) {
    return (
      <div className="documents">
        <SurfaceHeader title={t('document.title')} help={<SurfaceHelp surface="Documents" />} />
        <PermissionDenied />
      </div>
    );
  }

  const hasType = typeFilter !== 'all';
  // The column's own funnel narrows the rows that are here. The facet asks the engine: it is there for a link that names a
  // kind, where not every document came, and where the heads have no funnels.
  const typeFacet: FilterFacet[] = [
    {
      key: 'type',
      label: t('document.column.type'),
      options: DOCUMENT_TYPES.map((type) => ({ value: type, label: t(typeKey(type)) })),
      value: hasType ? typeFilter : null,
      onChange: (value) => setType(value === null ? 'all' : (DOCUMENT_TYPES.find((type) => type === value) ?? 'all')),
    },
  ];
  const offered = hasType || truncation !== null || !list.view.enabled ? typeFacet : NO_FACETS;
  const more = list.view.enabled ? moreOf(offered) : [];
  const clearFilters = () => {
    setSearch('');
    setType('all');
  };
  const emptyState = hasType ? (
    <EmptyState
      title={t('document.noMatch')}
      hint={t('document.noMatchHint')}
      action={{ label: t('document.clearFilters'), onClick: clearFilters }}
    />
  ) : (
    <EmptyState
      title={t('document.empty')}
      hint=""
      {...(canIssue
        ? { action: { label: t('document.new'), onClick: () => navigate('/documents/new') } }
        : {})}
    />
  );

  return (
    <div className="documents">
      <SurfaceHeader
        title={t('document.title')}
        {...(loading || error !== null ? {} : list.count)}
        help={<SurfaceHelp surface="Documents" />}
        actions={
          <>
            <PageViewMenu keys={LIST_PREFS} allHref="/my-settings?area=documents" />
            {canIssue && (
              <button type="button" className="btn btn--primary" onClick={() => navigate('/documents/new')}>
                {t('document.new')}
              </button>
            )}
          </>
        }
      />

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('document.search')}
        searchPlaceholder={t('document.search')}
        onClear={clearFilters}
        clearLabel={t('document.clearFilters')}
        active={search.trim() !== '' || (hasType && !list.view.enabled)}
        facets={list.view.enabled ? NO_FACETS : offered}
      >
        <NarrowHeads view={list.view} more={more} />
        {list.view.enabled && <SetFacets facets={offered} />}
      </FilterBar>

      <div className="documents-panel">
        {rowError !== null && <ErrorBanner error={rowError} />}

        <NarrowList room={1020} least={924} view={list.view} more={more}>
          <DataTable
            list={list}
            moreFilters={more}
            caption={t('document.title')}
            loading={loading}
            {...(error !== null ? { error } : {})}
            onRetry={() => void load()}
            emptyState={emptyState}
            rowHref={(doc) => documentHref(doc.id)}
            // Only the destructive row action (delete a draft / storno a posted document) belongs in the
            // overflow (M25); the forward steps live on the document's own detail surface.
            rowActions={(doc) => {
              const danger = documentActions(doc).overflow.find((a) => a.danger === true);
              return !canIssue || danger === undefined
                ? []
                : [{ key: 'danger', label: t(danger.labelKey), onSelect: () => setConfirm({ doc, action: danger }), danger: true }];
            }}
            rowActionsLabel={(doc) => t('document.rowActions', { name: doc.number ?? t('document.draftNumber') })}
            rowClassName={(doc) =>
              doc.status === 'draft'
                ? 'documents-row--draft'
                : doc.expired === true || VOID_STATES.has(doc.status)
                  ? 'documents-row--void'
                  : undefined
            }
          />
        </NarrowList>
      </div>

      {confirm !== null && (
        <ConfirmDialog
          message={
            confirm.action.kind === 'delete'
              ? t('document.action.deleteDraftConfirm')
              : t('document.action.cancelConfirm')
          }
          confirmLabel={t(confirm.action.labelKey)}
          onConfirm={() => void runConfirm()}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  );
}


/** The day; on a phone, where no head stands, a reader hears which day it is. */
function DayCell({ day }: { day: string | null }) {
  const t = useT();
  const alone = useNoHeads();
  if (day === null) return null;
  return (
    <>
      {alone && <span className="visually-hidden">{t('document.column.date')} </span>}
      {formatDate(day)}
    </>
  );
}

/**
 * The total cell: the document's own transaction total, and beside it the engine's own base-currency
 * total where a posting stamped one. The column heads the sum with VAT; a sum without says «netto». Both figures come straight off `list_documents`; the client sums
 * and rounds nothing (see the long note that stood on this cell before the DataTable move).
 */
function TotalCell({ doc }: { doc: DocumentDto }) {
  const t = useT();
  const baseTotal = postedBaseFigures(doc);
  return (
    <>
      {totalIsNet(doc) && <span className="documents-net">{t('document.net')} </span>}
      <SignedAmount minor={doc.totalMinor} currency={doc.currency} plus={false} spaced />
      {baseTotal !== null && (
        <span className="documents-base-total">
          <span className="visually-hidden">{t('invoice.fx.booked')} </span>
          {formatMoney(baseTotal.totalBaseMinor, baseTotal.baseCurrency)}
        </span>
      )}
    </>
  );
}

function StatusCell({ doc }: { doc: DocumentDto }) {
  const t = useT();
  const overdue = isOverdue(doc);
  return (
    <>
      <Status kind={doc.type === 'quote' ? (OFFER_KIND[offerState(doc)] ?? 'neutral') : documentStatusKind(doc.status, overdue)} label={t(stateKey(doc))} />
      {overdue && <span className="documents-overdue">{t('document.overdue')}</span>}
    </>
  );
}
