/**
 * E02 Spesen tab, layout A «Reiter mit Zeile» (the owner's pick for area 10 of 25.11.2026,
 * `docs/planning/artifacts/ui-pass-2511/areas/spesen.js`). D240 rows: sp-list-columns, sp-list-filters,
 * sp-list-lines, sp-rep-editor, sp-rep-history, sp-rep-reject-reason, sp-rep-return, sp-rep-cancel,
 * sp-exp-duplicate, sp-io-export, sp-list-bulk-approve, sp-rep-approve-preview, sp-pay-studio-bank, sp-pay-currency.
 *
 * Above the list: the view («Offen», «Alle», «Meine», each with its count), the search by title or person, the
 * filters, and at the end what is still owed (`aside`, the page's). The list: Nr., Person, Titel (a warning glyph
 * when a line carries one), Zeilen, Zustand, Eingereicht, Total; a closed claim reads dim. A row opens BELOW itself
 * (`ClaimDetail`) with its lines and its decisions as buttons: Genehmigen and Zurückzahlen are the two posting acts
 * (brass), each opening its preview first (P8); Zurückgeben, Ablehnen, Stornieren and Verwerfen ask their reason.
 *
 * The list is self-scoped by the engine (a reader without `hr.manage` / `spesen.approve` sees their own claims
 * only). The filters go to `expense_claim_list`; the view and the search narrow its answer. Embedded in the person
 * layout (C) the list is one person's (`employeeId`), without the person column and facet. The page head's `+` and
 * download arrive as `command`. Bulk approval exists only while `spesen.bulk_approve` is on, and nothing is
 * pre-ticked. Status is glyph AND label (`Status`); amounts are the book currency the engine labels the claim with.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, useT, formatDate } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { formatMonth } from '../../lib/format';
import { downloadCsv } from '../../lib/csv';
import { DataTable } from '../../components/DataTable';
import { useJustAdded, useTableList, useTablePick, type TableColumn } from '../../components/TableList';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { IconButton } from '../../components/IconButton';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Status } from '../../components/Status';
import { WarnTriangleGlyph } from '../../components/icons';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { EmptyState, ErrorBanner, PermissionDenied, refusalText } from '../../components/states';
import { ApproveDialog } from './ApproveDialog';
import { ReimburseDialog } from './ReimburseDialog';
import { ReasonConfirm } from './ReasonConfirm';
import { Money, PhoneHeads, useHeldOpen } from './listParts';
import { ClaimDetail } from './ClaimDetail';
import {
  AMOUNT_BANDS,
  CLAIM_KIND,
  CLAIM_STATUSES,
  CLOSED_CLAIM_STATUSES,
  OPEN_CLAIM_STATUSES,
  newKey,
  parseCategory,
  parseClaim,
  parseEmployee,
  rateShort,
  recentMonths,
  rowsOf,
  type Category,
  type Claim,
  type Employee,
  type HrCommand,
  type Option,
} from './model';
import { bookDayOf, bookToday } from '../../lib/bookDay';

/** The purchase-side tax kinds a Spesen line may carry: mirrors `EXPENSE_TAX_KINDS` in `claims.ts`. */
const EXPENSE_TAX_KINDS: readonly string[] = ['input', 'import', 'reverse_charge'];
// The confirm's role, passed as a value the way LandedCosts does (the modal-role guard reads literals).
const ALERT_DIALOG = 'alertdialog' as const;
const claimKey = (c: Claim): string => c.id;
/** Only a submitted claim can be approved. */
const notSubmitted = (c: Claim): boolean => c.status !== 'submitted';

type ReasonAct = { kind: 'reject' | 'return' | 'cancel' | 'reverse'; claim: Claim };
type View = 'open' | 'all' | 'mine';

const REASON_VERB: Record<ReasonAct['kind'], string> = {
  reject: 'expense_claim_reject',
  return: 'expense_claim_return',
  cancel: 'expense_claim_cancel',
  reverse: 'expense_claim_reverse',
};

function todayIso(): string {
  return bookToday();
}

export interface ClaimsTabProps {
  /** One person's claims (the person layout C): no person column, no person facet. */
  employeeId?: string;
  /** The page head's `+` (a new claim) and download (the CSV of the filters in force). */
  command?: HrCommand | null;
  /** The press was acted on: the page clears it. */
  onCommandDone?: () => void;
  /** A write moved a claim: the page re-reads its counts. */
  onChanged?: () => void;
  /** Drawn at the end of the tool row: what is still owed. */
  aside?: ReactNode;
}

export function ClaimsTab({ employeeId: fixedEmployee, command = null, onCommandDone, onChanged, aside }: ClaimsTabProps = {}) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { whoami } = useCapabilities();
  const canSubmit = useCan('spesen.submit');
  const canApprove = useCan('spesen.approve');
  const canManage = useCan('hr.manage');
  const canPost = useCan('post');
  const canCancel = useCan('cancel_bookings');
  const canPay = useCan('pay');
  const [columnsPref] = usePref<string>('spesen.columns');
  const [lineVatPref] = usePref<string>('spesen.line_vat');
  const extraColumns = columnsPref === 'all';
  const today = todayIso();

  const [claims, setClaims] = useState<Claim[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  // The view narrows the answer; the facets go to the engine (sp-list-filters).
  const [view, setView] = useState<View>('open');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [personFacet, setPersonFacet] = useState<string | null>(null);
  const [period, setPeriod] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [band, setBand] = useState<string | null>(null);
  const employeeId = fixedEmployee ?? personFacet;

  const [employees, setEmployees] = useState<Employee[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [taxCodes, setTaxCodes] = useState<Option[]>([]);
  const [projects, setProjects] = useState<Option[]>([]);
  const [costCenters, setCostCenters] = useState<Option[]>([]);
  const [lookedUp, setLookedUp] = useState(false);
  const [bulkOn, setBulkOn] = useState(false);
  /** What the last bulk approval did not approve, each claim with its reason. */
  const [bulkRefused, setBulkRefused] = useState<string | null>(null);
  // The claim just made is seen, whatever the heads filter (`useJustAdded`).
  const added = useRef<(key: string | null | undefined) => void>(() => {});

  const [approving, setApproving] = useState<Claim | null>(null);
  const [paying, setPaying] = useState<Claim | null>(null);
  const [reasonAct, setReasonAct] = useState<ReasonAct | null>(null);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [creating, setCreating] = useState(false);

  const readSeq = useRef(0);
  // `quiet`: a re-read after the person's own write keeps the table (and an open row) on screen.
  const load = useCallback(async (quiet = false) => {
    if (workspaceId === null) return;
    readSeq.current += 1;
    const mine = readSeq.current;
    if (!quiet) setLoading(true);
    setFailed(false);
    setDenied(false);
    const bandRange = band !== null ? AMOUNT_BANDS[band] : undefined;
    const res = await client.call('expense_claim_list', {
      workspaceId,
      ...(status !== null ? { status } : {}),
      ...(employeeId !== null ? { employeeId } : {}),
      ...(period !== null ? { period } : {}),
      ...(projectId !== null ? { projectId } : {}),
      ...(bandRange?.min !== undefined ? { minTotalMinor: bandRange.min } : {}),
      ...(bandRange?.max !== undefined ? { maxTotalMinor: bandRange.max } : {}),
    });
    // D153: an answer a newer read overtook (the person changed a filter meanwhile) is dropped.
    if (mine !== readSeq.current) return;
    setLoading(false);
    if (isErr(res.body)) {
      if (res.body.error === 'permission_denied' || res.status === 403) setDenied(true);
      else setFailed(true);
      return;
    }
    const rows = rowsOf(res.body, 'claims');
    if (rows === null) {
      setFailed(true);
      return;
    }
    setClaims(rows.map(parseClaim));
  }, [client, workspaceId, status, employeeId, period, projectId, band]);

  useEffect(() => {
    void load();
  }, [load]);

  // The lookups the facets, the create dialog and the line editor read. Supplementary: a refusal narrows
  // to an empty picker, never to a dead tab.
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void (async () => {
      const [emp, cat, vat, proj, bulk, centers] = await Promise.all([
        client.call('hr_employee_list', { workspaceId }),
        client.call('expense_category_list', { workspaceId }),
        client.call('vat_codes', { workspaceId }),
        client.call('project_list', { workspaceId }),
        client.call('settings_get', { workspaceId, key: 'spesen.bulk_approve' }),
        client.call('list_cost_centers', { workspaceId }),
      ]);
      if (!live) return;
      setLookedUp(true);
      if (!isErr(emp.body)) setEmployees((rowsOf(emp.body, 'employees') ?? []).map(parseEmployee));
      if (!isErr(cat.body)) setCategories((rowsOf(cat.body, 'categories') ?? []).map(parseCategory));
      if (!isErr(vat.body)) {
        setTaxCodes(
          (rowsOf(vat.body, 'taxCodes') ?? [])
            .filter((c) => c.active !== false && EXPENSE_TAX_KINDS.includes(String(c.kind)))
            .map((c) => ({
              id: String(c.code),
              label: typeof c.label === 'string' && c.label !== '' ? `${String(c.code)}, ${c.label}` : String(c.code),
              short: typeof c.rateBp === 'number' && c.rateBp > 0 ? rateShort(c.rateBp) : String(c.code),
            })),
        );
      }
      if (!isErr(proj.body)) setProjects((rowsOf(proj.body, 'projects') ?? []).map((p) => ({ id: String(p.id), label: String(p.name ?? p.code ?? p.id) })));
      if (!isErr(bulk.body)) {
        const value = (bulk.body as { setting?: { value?: unknown } }).setting?.value;
        setBulkOn(value === 'on' || value === true);
      }
      if (!isErr(centers.body)) {
        setCostCenters(
          (rowsOf(centers.body, 'costCenters') ?? []).map((c) => ({ id: String(c.id), label: [c.code, c.name].filter((x) => typeof x === 'string' && x !== '').join(' ') || String(c.id) })),
        );
      }
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const reread = useCallback(async () => {
    await load(true);
    onChanged?.();
  }, [load, onChanged]);

  const write = useCallback(
    async (verb: string, input: Record<string, unknown>, answered?: (body: Record<string, unknown>) => void): Promise<boolean> => {
      if (workspaceId === null) return false;
      setWriteError(null);
      setBulkRefused(null);
      const res = await client.call(verb, { workspaceId, ...input, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return false;
      }
      // A copy is a new claim: a head's filter must not hide it.
      if (verb === 'expense_claim_duplicate') added.current(String((res.body as { claimId?: unknown }).claimId ?? ''));
      answered?.(res.body as Record<string, unknown>);
      await reread();
      return true;
    },
    [client, workspaceId, reread],
  );

  const ownEmployee = employees.find((e) => whoami?.actor !== undefined && e.actorRef !== null && e.actorRef === whoami.actor);
  const inView = useCallback(
    (c: Claim, v: View): boolean => (v === 'open' ? OPEN_CLAIM_STATUSES.includes(c.status) : v === 'mine' ? ownEmployee !== undefined && c.employeeId === ownEmployee.id : true),
    [ownEmployee],
  );

  const filtersOn = status !== null || personFacet !== null || period !== null || projectId !== null || band !== null || search.trim() !== '';
  const clearFilters = () => {
    setSearch('');
    setStatus(null);
    setPersonFacet(null);
    setPeriod(null);
    setProjectId(null);
    setBand(null);
  };

  const facets: FilterFacet[] = [
    { key: 'status', label: t('hr.claim.status'), options: CLAIM_STATUSES.map((s) => ({ value: s, label: t(`spesen.status.${s}`) })), value: status, onChange: setStatus },
    ...(fixedEmployee === undefined && employees.length > 1
      ? [{ key: 'person', label: t('spesen.col.person'), options: employees.map((e) => ({ value: e.id, label: `${e.firstName} ${e.lastName}`.trim() })), value: personFacet, onChange: setPersonFacet }]
      : []),
    { key: 'period', label: t('spesen.col.period'), options: recentMonths(today).map((m) => ({ value: m, label: formatMonth(m, locale) })), value: period, onChange: setPeriod },
    ...(projects.length > 0 ? [{ key: 'project', label: t('spesen.line.project'), options: projects.map((p) => ({ value: p.id, label: p.label })), value: projectId, onChange: setProjectId }] : []),
    {
      key: 'amount',
      label: t('spesen.filter.amount'),
      options: Object.keys(AMOUNT_BANDS).map((b) => ({ value: b, label: t(`spesen.filter.band.${b}`) })),
      value: band,
      onChange: setBand,
    },
  ];

  const exportCsv = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    const res = await client.call('expense_claim_export', {
      workspaceId,
      ...(status !== null ? { status } : {}),
      ...(period !== null ? { period } : {}),
      ...(employeeId !== null ? { employeeId } : {}),
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    const body = res.body as { filename?: string; csv?: string };
    downloadCsv(typeof body.filename === 'string' && body.filename !== '' ? body.filename : 'spesen.csv', typeof body.csv === 'string' ? body.csv : '');
  }, [client, workspaceId, status, period, employeeId]);

  // The page head's tools: a press is acted on once, then handed back as done.
  useEffect(() => {
    if (command === null) return;
    onCommandDone?.();
    if (command.kind === 'add') setCreating(true);
    else void exportCsv();
  }, [command, onCommandDone, exportCsv]);

  // The decisions under an opened claim's lines. The two posting acts are brass and open their preview first.
  const decisions = (c: Claim): ReactNode => {
    const copy =
      canSubmit && (c.status === 'draft' || CLOSED_CLAIM_STATUSES.includes(c.status)) ? (
        <IconButton icon="copy" name={t('spesen.action.duplicate')} context={c.title} onClick={() => void write('expense_claim_duplicate', { claimId: c.id })} />
      ) : null;
    return (
      <>
        {c.status === 'submitted' && canApprove && (
          <>
            {/* Approve posts (spesen.approve AND post); without post the engine would refuse, so it is not offered. */}
            {canPost && (
              <button type="button" className="btn btn--primary" onClick={() => setApproving(c)}>
                {t('spesen.action.approve')}
              </button>
            )}
            <button type="button" className="btn btn--secondary" onClick={() => setReasonAct({ kind: 'return', claim: c })}>
              {t('spesen.action.return')}
            </button>
            <button type="button" className="btn btn--ghost" onClick={() => setReasonAct({ kind: 'reject', claim: c })}>
              {t('spesen.action.reject')}
            </button>
          </>
        )}
        {c.status === 'approved' && canApprove && (
          <>
            {canPay && canPost && (
              <button type="button" className="btn btn--primary" onClick={() => setPaying(c)}>
                {t('spesen.action.reimburse')}
              </button>
            )}
            {canPost && canCancel && (
              <button type="button" className="btn btn--ghost" onClick={() => setReasonAct({ kind: 'reverse', claim: c })}>
                {t('spesen.action.reverse')}
              </button>
            )}
          </>
        )}
        {c.status === 'draft' && canSubmit && (
          <button type="button" className="btn btn--ghost" onClick={() => setReasonAct({ kind: 'cancel', claim: c })}>
            {t('spesen.action.cancel')}
          </button>
        )}
        {copy}
      </>
    );
  };

  // At phone width a claim reads as two lines (Hr.css `hr-ph`), as the pick draws it: the person (in one person's
  // list, the title) and the total, then the state and the number. The other columns leave the phone row.
  const as = useHeldOpen(claims, openId, claimKey);
  const columns = useMemo<TableColumn<Claim>[]>(
    () => [
      { key: 'no', header: t('spesen.col.no'), value: (c) => c.number, render: (c) => <span className="t-num" data-ph="d">{c.number ?? ''}</span> },
      ...(fixedEmployee === undefined ? [{ key: 'person', header: t('spesen.col.person'), value: (c: Claim) => c.employeeName, render: (c: Claim) => <span data-ph="a">{c.employeeName ?? ''}</span> }] : []),
      {
        key: 'title',
        header: t('hr.claim.title'),
        name: true,
        fill: true,
        value: (c) => c.title,
        render: (c) => {
          const warned = c.lines.filter((l) => l.warnings.length > 0).length;
          return (
            <span className="hr-title" {...(fixedEmployee !== undefined ? { 'data-ph': 'a' } : {})} title={c.title}>
              {warned > 0 && (
                <span className="hr-glyph hr-glyph--warn" role="img" aria-label={t('spesen.col.warned', { n: String(warned) })} title={t('spesen.col.warned', { n: String(warned) })}>
                  <WarnTriangleGlyph size={14} />
                </span>
              )}
              <span className="hr-ellip">{c.title}</span>
            </span>
          );
        },
      },
      // `spesen.columns` = all shows the month from the start; else it waits in the gear.
      { key: 'period', header: t('spesen.col.period'), hidden: !extraColumns, value: (c) => (c.period !== null ? formatMonth(c.period, locale) : null), order: (c) => (c.period !== null ? Number(c.period.replace('-', '')) : null) },
      { key: 'lines', header: t('spesen.col.lines'), kind: 'number', value: (c) => as(c).lineCount, render: (c) => (c.lineCount === null ? '' : String(c.lineCount)) },
      {
        key: 'status',
        header: t('hr.claim.status'),
        kind: 'status',
        value: (c) => t(`spesen.status.${as(c).status}`),
        order: (c) => (CLAIM_STATUSES as readonly string[]).indexOf(as(c).status),
        render: (c) => <span data-ph="c"><Status kind={CLAIM_KIND[c.status] ?? 'neutral'} label={t(`spesen.status.${c.status}`)} /></span>,
      },
      {
        key: 'submitted',
        header: t('spesen.col.submitted'),
        kind: 'date',
        value: (c) => {
          const at = as(c).submittedAt;
          return at !== null ? bookDayOf(at) : null;
        },
        render: (c) => <span className="t-num">{c.submittedAt !== null ? formatDate(bookDayOf(c.submittedAt)) : '–'}</span>,
      },
      // What an approval books and a reimbursement pays: never hidden.
      {
        key: 'total',
        header: t('hr.claim.total'),
        kind: 'amount',
        always: true,
        value: (c) => {
          const { totalBaseMinor, currency } = as(c);
          return totalBaseMinor === null || currency === '' ? null : { minor: totalBaseMinor, currency };
        },
        render: (c) => (c.totalBaseMinor === null || c.currency === '' ? '' : <span data-ph="b"><Money minor={c.totalBaseMinor} currency={c.currency} /></span>),
      },
    ],
    [t, locale, fixedEmployee, extraColumns, as],
  );
  const keep = useCallback(
    (c: Claim) => inView(c, view) && (search.trim() === '' || `${c.number ?? ''} ${c.title} ${c.employeeName ?? ''}`.toLowerCase().includes(search.trim().toLowerCase())),
    [inView, view, search],
  );
  const list = useTableList<Claim>({
    id: 'hr-claims',
    // Filters that name a person or an amount are one company's own.
    headId: `hr-claims.${workspaceId ?? ''}`,
    name: t('hr.tab.claims'),
    columns,
    rows: claims,
    rowKey: claimKey,
    loads: 'all',
    keep,
    // One person's list is another one each time: its filter and sort end with it.
    ...(fixedEmployee === undefined ? {} : { remember: false }),
  });
  added.current = useJustAdded(list);
  // The bulk approval takes the ticked claims the view, the search and the filters leave, never one out of sight.
  const pick = useTablePick(list, { label: (c) => t('spesen.bulk.select', { title: c.title }), allLabel: t('spesen.bulk.selectAll'), isDisabled: notSubmitted });

  const bulkCandidates = claims.filter((c) => c.status === 'submitted');
  const showBulk = bulkOn && canApprove && canPost;

  const runBulk = async () => {
    setBulkConfirm(false);
    const asked = pick.rows;
    // The engine answers per claim: a refused one stays ticked and is said with its reason, never passed over as approved.
    await write('expense_claim_approve_many', { claimIds: asked.map(claimKey), confirm: true }, (body) => {
      const results = Array.isArray(body.results) ? (body.results as { claimId?: unknown; ok?: unknown; error?: unknown }[]) : [];
      const refused = results.filter((r) => r.ok !== true);
      pick.set(refused.map((r) => String(r.claimId)));
      if (refused.length === 0) return;
      const why = refused.map((r) => {
        const claim = asked.find((c) => c.id === r.claimId);
        return `«${claim?.title ?? String(r.claimId)}»: ${refusalText(t, { ok: false, error: String(r.error ?? '') }, { own: 'hr.error' })}`;
      });
      setBulkRefused([t('spesen.bulk.refused', { n: String(refused.length), of: String(asked.length) }), ...why].join(' '));
    });
  };

  if (denied) return <PermissionDenied title={t('hr.denied.title')} body={t('hr.denied.body')} />;
  if (failed) return <ErrorBanner context="read" message={t('hr.error.load')} onRetry={() => void load()} />;

  const viewCount = (v: View) => claims.filter((c) => inView(c, v)).length;
  const views: View[] = ownEmployee !== undefined && fixedEmployee === undefined ? ['open', 'all', 'mine'] : ['open', 'all'];
  const viewNarrows = view !== 'all' && claims.length > 0;

  // The page's own words where its view, its search or the engine's filters leave nothing.
  const emptyState = filtersOn ? (
    <EmptyState title={t('hr.empty.claims')} filtered={{ onClear: clearFilters, clearLabel: t('spesen.filter.clear') }} />
  ) : viewNarrows ? (
    <EmptyState title={t('spesen.view.empty')} filtered={{ onClear: () => setView('all'), clearLabel: t('spesen.view.showAll') }} />
  ) : (
    <EmptyState title={t('hr.empty.claims')} {...(canSubmit ? { action: { label: t('spesen.action.new'), onClick: () => setCreating(true) } } : {})} />
  );

  return (
    <div className="hr-panel hr-ph">
      <div className="hr-tbar">
        <span className="hr-view">
          <Select
            value={view}
            onChange={(v) => setView(v === 'all' || v === 'mine' ? v : 'open')}
            options={views.map((v) => ({ value: v, label: `${t(`spesen.view.${v}`)} ${viewCount(v)}` }))}
            ariaLabel={t('spesen.view.label')}
          />
        </span>
        <FilterBar
          searchValue={search}
          onSearchChange={setSearch}
          searchLabel={t(fixedEmployee === undefined ? 'spesen.search' : 'spesen.searchTitle')}
          searchPlaceholder={t(fixedEmployee === undefined ? 'spesen.search' : 'spesen.searchTitle')}
          onClear={clearFilters}
          clearLabel={t('spesen.filter.clear')}
          active={filtersOn}
          facets={facets}
        >
          <PhoneHeads view={list.view} />
          {aside}
        </FilterBar>
      </div>

      {writeError !== null && <ErrorBanner error={writeError} message={refusalText(t, writeError, { own: 'hr.error' })} />}
      {bulkRefused !== null && <ErrorBanner message={bulkRefused} />}

      {showBulk && pick.rows.length > 0 && (
        <div className="hr-bulk" role="toolbar" aria-label={t('spesen.bulk.label')}>
          <span className="t-num">{t('spesen.bulk.count', { n: String(pick.rows.length) })}</span>
          <button type="button" className="btn btn--primary" onClick={() => setBulkConfirm(true)}>
            {t('spesen.bulk.approve')}
          </button>
          <IconButton icon="close" small name={t('spesen.bulk.clear')} context={t('spesen.bulk.label')} onClick={pick.clear} />
        </div>
      )}

      <DataTable
        list={list}
        loading={loading}
        caption={t('hr.tab.claims')}
        rowClassName={(c) => (CLOSED_CLAIM_STATUSES.includes(c.status) ? 'hr-row--closed' : undefined)}
        expand={{
          render: (c) =>
            workspaceId === null ? null : (
              <ClaimDetail
                claimId={c.id}
                categories={categories}
                taxCodes={taxCodes}
                projects={projects}
                costCenters={costCenters}
                canWrite={canSubmit}
                today={today}
                lineVat={lineVatPref !== 'hide'}
                extraColumns={extraColumns}
                decisions={decisions(claims.find((x) => x.id === c.id) ?? c)}
                onChanged={() => void reread()}
              />
            ),
          label: (c) => t('spesen.rowOpen', { title: c.title }),
          openKey: openId,
          onOpenChange: setOpenId,
        }}
        {...(showBulk && bulkCandidates.length > 0 ? { pick } : {})}
        emptyState={emptyState}
        noMatch={list.view.activeCount === 0 ? emptyState : undefined}
      />

      {approving !== null && (
        <ApproveDialog
          claim={claims.find((c) => c.id === approving.id) ?? approving}
          onClose={() => setApproving(null)}
          onDone={() => {
            setApproving(null);
            void reread();
          }}
        />
      )}
      {paying !== null && (
        <ReimburseDialog
          claim={paying}
          onClose={() => setPaying(null)}
          onDone={() => {
            setPaying(null);
            void reread();
          }}
        />
      )}
      {reasonAct !== null && (
        <ReasonConfirm
          title={t(`spesen.${reasonAct.kind}Dialog.title`, { title: reasonAct.claim.title })}
          body={t(`spesen.${reasonAct.kind}Dialog.body`)}
          confirmLabel={t(`spesen.${reasonAct.kind}Dialog.confirm`)}
          danger={reasonAct.kind !== 'return'}
          verb={REASON_VERB[reasonAct.kind]}
          onCancel={() => setReasonAct(null)}
          onConfirm={(reason) => {
            const act = reasonAct;
            setReasonAct(null);
            void write(REASON_VERB[act.kind], { claimId: act.claim.id, ...(reason !== undefined ? { reason } : {}) });
          }}
        />
      )}
      {bulkConfirm && (
        <Modal
          open
          onClose={() => setBulkConfirm(false)}
          role={ALERT_DIALOG}
          title={t('spesen.bulk.title', { n: String(pick.rows.length) })}
          closeLabel={t('spesen.reverseDialog.cancel')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setBulkConfirm(false)}>
                {t('spesen.reverseDialog.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void runBulk()}>
                {t('spesen.bulk.approve')}
              </button>
            </>
          }
        >
          <ConsequenceLine verb="expense_claim_approve" />
        </Modal>
      )}
      {creating && (
        <CreateClaim
          employees={fixedEmployee !== undefined ? employees.filter((e) => e.id === fixedEmployee) : employees}
          ownActor={whoami?.actor ?? null}
          mayChoose={canManage || canApprove}
          loaded={lookedUp}
          today={today}
          onCancel={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            setView('open');
            setSearch('');
            added.current(id);
            void reread().then(() => setOpenId(id));
          }}
        />
      )}
    </div>
  );
}

interface CreateClaimProps {
  employees: readonly Employee[];
  ownActor: string | null;
  /** A manager or approver creates for anyone; everybody else for their own person only. */
  mayChoose: boolean;
  /** The roster has answered: until then an empty choice is not yet a missing link. */
  loaded: boolean;
  today: string;
  onCancel: () => void;
  onCreated: (claimId: string) => void;
}

/** "Neue Abrechnung": the person (yours when you have one), a title and the month it covers. */
function CreateClaim({ employees, ownActor, mayChoose, loaded, today, onCancel, onCreated }: CreateClaimProps) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const own = employees.find((e) => ownActor !== null && e.actorRef === ownActor);
  const choices = mayChoose ? employees.filter((e) => !e.archived) : own !== undefined ? [own] : [];
  const [employeeId, setEmployeeId] = useState(own?.id ?? (choices.length === 1 ? (choices[0]?.id ?? '') : ''));
  const [title, setTitle] = useState('');
  const [period, setPeriod] = useState(today.slice(0, 7));
  const [error, setError] = useState<Err | null>(null);
  const ready = employeeId !== '' && title.trim() !== '';
  // The roster may answer after the dialog opened (the head's + on a fresh tab): one choice is then the choice.
  const only = own?.id ?? (choices.length === 1 ? choices[0]?.id : undefined);
  useEffect(() => {
    if (employeeId === '' && only !== undefined) setEmployeeId(only);
  }, [employeeId, only]);

  const create = async () => {
    if (workspaceId === null || !ready) return;
    setError(null);
    const res = await client.call('expense_claim_create', { workspaceId, employeeId, title: title.trim(), period, idempotencyKey: newKey() });
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    const id = (res.body as { claimId?: string }).claimId;
    onCreated(typeof id === 'string' ? id : '');
  };

  return (
    <Modal
      open
      onClose={onCancel}
      title={t('spesen.action.new')}
      closeLabel={t('spesen.reverseDialog.cancel')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onCancel}>
            {t('spesen.reverseDialog.cancel')}
          </button>
          <button type="submit" form="hr-create-claim" className="btn btn--secondary" disabled={!ready}>
            {t('spesen.create.save')}
          </button>
        </>
      }
    >
      <form
        id="hr-create-claim"
        className="hr-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'hr.error' })} />}
        {!loaded ? null : choices.length === 0 ? (
          <p className="hr-line">{t('hr.error.needs_employee_link')}</p>
        ) : (
          <Field label={t('spesen.col.person')}>
            <Select
              value={employeeId}
              onChange={setEmployeeId}
              placeholder={t('spesen.create.personChoose')}
              options={choices.map((e) => ({ value: e.id, label: `${e.firstName} ${e.lastName}`.trim() }))}
              ariaLabel={t('spesen.col.person')}
            />
          </Field>
        )}
        <Field label={t('hr.claim.title')}>
          <input className="field" value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label={t('spesen.col.period')}>
          <Select value={period} onChange={setPeriod} options={recentMonths(today).map((m) => ({ value: m, label: formatMonth(m, locale) }))} ariaLabel={t('spesen.col.period')} />
        </Field>
      </form>
    </Modal>
  );
}
