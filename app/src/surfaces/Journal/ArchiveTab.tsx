/**
 * G13, the Archiv tab on the Journal surface (spec §6): the prior system's journal, read-only,
 * beside the live ledger and NEVER mixed with it.
 *
 * THE FIVE SPECIFIED SAFEGUARDS (canon pass finding 24; they are the spec, not builder taste):
 *  1. A persistent, NON-DISMISSIBLE provenance band: source system, covered range, "nicht Teil der
 *     TILL-Belegkette". It has no close control, and it renders in every non-empty state.
 *  2. Visibly DIFFERENT row treatment: muted ink plus an archive glyph with an accessible name on
 *     every row, never the live journal's row style.
 *  3. NO live-style drill-in: a row expands into a plain read-only detail, carrying the same
 *     provenance band, with no edit, reverse or post affordance anywhere.
 *  4. HARD PARTITION: this component renders `gl_archive_query` results and nothing else. It shares
 *     no list state, no filter state and no row model with the live table, so a mixed result set
 *     cannot exist even transiently.
 *  5. The comparative label lives on `Reports.tsx` (the column header carries it there).
 *
 * The purge lives behind the OVERFLOW on the periods view, confirmed by typing the year being purged
 * (D204 point 5: no reason; the purge record keeps who and when; an optional note only when the
 * workspace asks, `audit.ask_reason`); it is never a button beside the query. `retention_active` renders the date
 * AND the statutory reference. Permission-denied renders A24's padlock naming the capability.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type SVGProps } from 'react';

import { DateField } from '../../components/DateField';
import { FloatingCard } from '../../components/FloatingCard';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { SignedAmount } from '../../components/SignedAmount';
import { useAllRows, useTableList, type TableColumn } from '../../components/TableList';
import { optionalReason, useAskReason } from '../../lib/useAskReason';

/** D204 point 5: the year a purge of `from`..`to` (YYYY-MM) is confirmed with; null until both are periods. */
export function purgeYearOf(from: string, to: string): string | null {
  const shape = /^\d{4}-\d{2}$/;
  if (!shape.test(from) || !shape.test(to)) return null;
  const a = from.slice(0, 4);
  const b = to.slice(0, 4);
  return a === b ? a : `${a}-${b}`;
}

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT, useI18n, formatMoney, formatDate } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { Skeleton, EmptyState, ErrorBanner, PermissionDenied } from '../../components/states';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';

interface ArchiveLine {
  sourceAccount: string;
  sourceAccountName: string | null;
  targetNumber: string | null;
  targetName: string | null;
  debitMinor: number;
  creditMinor: number;
  currency: string | null;
  description: string | null;
}

interface ArchiveEntry {
  entryId: string;
  sourceEntryId: string | null;
  date: string;
  description: string | null;
  balanced: boolean;
  lines: ArchiveLine[];
}

interface Provenance {
  system: string | null;
  from: string | null;
  to: string | null;
}

interface ArchivePeriod {
  period: string;
  entryCount: number;
  retentionUntil: string;
  purged: boolean;
}

interface Meta {
  total: number;
  provenance: Provenance;
}

interface Filters {
  from: string;
  to: string;
  sourceAccount: string;
  text: string;
}

const EMPTY_FILTERS: Filters = { from: '', to: '', sourceAccount: '', text: '' };

/** Up to this many entries the whole answer is read, so the heads can sort and filter it; above it the pages stay. */
const WHOLE_MAX = 2000;
/** `gl_archive_query` answers this many a page. */
const PAGE_SIZE = 50;

const entryKey = (entry: ArchiveEntry): string => entry.entryId;
const periodKey = (p: ArchivePeriod): string => p.period;

/** A small archive-box glyph. Decorative beside its text, named for screen readers on rows. */
function ArchiveGlyph(props: SVGProps<SVGSVGElement> & { title?: string }) {
  const { title, ...rest } = props;
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title === undefined ? undefined : 'img'}
      aria-hidden={title === undefined ? 'true' : undefined}
      aria-label={title}
      focusable="false"
      {...rest}
    >
      <rect x="3" y="4" width="18" height="5" rx="1" />
      <path d="M5 9v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9" />
      <path d="M10 13h4" />
    </svg>
  );
}

/** The periods the archive holds, with how long each is kept. */
function PeriodsTable({ periods }: { periods: readonly ArchivePeriod[] }) {
  const t = useT();
  const { locale } = useI18n();
  const columns = useMemo<TableColumn<ArchivePeriod>[]>(
    () => [
      { key: 'period', header: t('archive.periods.period'), name: true, kind: 'date', value: (p) => `${p.period}-01`, render: (p) => formatCalendar(p.period, locale) },
      { key: 'entries', header: t('archive.periods.entries'), kind: 'number', value: (p) => p.entryCount },
      { key: 'retention', header: t('archive.periods.retentionUntil'), kind: 'date', value: (p) => p.retentionUntil },
      { key: 'status', header: t('archive.periods.status'), kind: 'status', value: (p) => (p.purged ? t('archive.periods.purged') : null), render: (p) => (p.purged ? t('archive.periods.purged') : '') },
    ],
    [t, locale],
  );
  const list = useTableList<ArchivePeriod>({ id: 'archive-periods', name: t('archive.periods.title'), columns, rows: periods, rowKey: periodKey, loads: 'all' });
  return <DataTable list={list} caption={t('archive.periods.title')} rowClassName={() => 'journal-archive-row'} />;
}

/** The non-dismissible provenance band (safeguard 1). Text, not styling, so a reader hears it. */
function ProvenanceBand({ provenance }: { provenance: Provenance }) {
  const t = useT();
  return (
    <p className="journal-archive-band" data-testid="archive-provenance">
      <ArchiveGlyph />
      {t('archive.provenance', {
        system: provenance.system ?? '?',
        from: provenance.from === null ? '?' : formatDate(provenance.from),
        to: provenance.to === null ? '?' : formatDate(provenance.to),
      })}
    </p>
  );
}

export function ArchiveTab({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const client = useClient();

  // What is typed, and what was asked for: the archive is queried on «Anwenden» only.
  const [query, setQuery] = useState<{ filters: Filters; page: number }>({ filters: EMPTY_FILTERS, page: 1 });
  const [meta, setMeta] = useState<Meta | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [openEntry, setOpenEntry] = useState<string | null>(null);
  const [showPeriods, setShowPeriods] = useState(false);
  const [periods, setPeriods] = useState<ArchivePeriod[] | null>(null);
  const [periodsDenied, setPeriodsDenied] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const purgeRef = useRef<HTMLDivElement | null>(null);
  const purgeAnchor = useRef<HTMLDivElement | null>(null);
  const [purgeForm, setPurgeForm] = useState({ from: '', to: '', year: '', reason: '' });
  const askReason = useAskReason();
  // D204 point 5: the year (or `2012-2013` for a range over two years) the person types to confirm.
  const purgeYear = purgeYearOf(purgeForm.from, purgeForm.to);
  const [purgeResult, setPurgeResult] = useState<string | null>(null);
  const purgeSeq = useRef(0);

  const read = useCallback(
    async ({ offset }: { offset: number }) => {
      const { filters: applied, page } = query;
      const input: Record<string, unknown> = { workspaceId, page: page + offset / PAGE_SIZE };
      if (applied.from !== '') input.from = applied.from;
      if (applied.to !== '') input.to = applied.to;
      if (applied.sourceAccount !== '') input.sourceAccount = applied.sourceAccount;
      if (applied.text !== '') input.text = applied.text;
      const { body } = await client.call('gl_archive_query', input);
      if (isErr(body)) return body;
      const entries = body.entries as ArchiveEntry[];
      const total = body.total as number;
      setMeta({ total, provenance: body.provenance as Provenance });
      // A large archive is read one page at a time: the answer says it is whole, so nothing further is asked.
      return { rows: entries, total: total > WHOLE_MAX ? entries.length : total };
    },
    [client, workspaceId, query],
  );
  const archive = useAllRows<ArchiveEntry>(read);
  const load = (applied: Filters, page: number) => setQuery({ filters: applied, page });
  const large = (meta?.total ?? 0) > WHOLE_MAX;

  const columns = useMemo<TableColumn<ArchiveEntry>[]>(
    () => [
      { key: 'date', header: t('journal.columns.date'), kind: 'date', value: (e) => e.date },
      {
        key: 'ref',
        header: t('journal.columns.ref'),
        name: true,
        value: (e) => e.sourceEntryId ?? formatDate(e.date),
        render: (e) => (
          <span className="journal-archive-open">
            <ArchiveGlyph title={t('archive.rowGlyph')} />
            {e.sourceEntryId ?? formatDate(e.date)}
          </span>
        ),
      },
      { key: 'description', header: t('journal.columns.description'), fill: true, value: (e) => e.description },
      {
        key: 'amount',
        header: t('journal.columns.amount'),
        kind: 'amount',
        value: (e) => ({ minor: e.lines.reduce((sum, l) => sum + l.debitMinor, 0), currency: e.lines[0]?.currency ?? 'CHF' }),
        render: (e) => <SignedAmount minor={e.lines.reduce((sum, l) => sum + l.debitMinor, 0)} currency={e.lines[0]?.currency ?? 'CHF'} plus={false} spaced />,
      },
      {
        key: 'flags',
        header: t('archive.columns.flags'),
        kind: 'status',
        value: (e) =>
          [e.balanced ? null : t('archive.row.unbalanced'), e.lines.some((l) => l.targetNumber === null) ? t('archive.row.unmapped') : null].filter((x) => x !== null).join(', ') || null,
        /* K-22: each flag is the shared Status word, glyph plus word, never a chip. */
        render: (e) => (
          <span className="journal-archive-flags">
            {!e.balanced && <Status kind="warn" label={t('archive.row.unbalanced')} />}
            {e.lines.some((l) => l.targetNumber === null) && <Status kind="warn" label={t('archive.row.unmapped')} />}
          </span>
        ),
      },
    ],
    [t],
  );
  // One page of a large archive is not the list: it neither sorts nor filters, the form above asks the engine.
  const list = useTableList<ArchiveEntry>({ id: 'archive-entries', columns, rows: archive.rows, rowKey: entryKey, loads: archive.loads, sortable: !large, filterable: !large });
  const lineColumns = useMemo<DataTableColumn<ArchiveLine>[]>(
    () => [
      { key: 'source', header: t('archive.columns.sourceAccount'), render: (l) => `${l.sourceAccount}${l.sourceAccountName !== null ? ` ${l.sourceAccountName}` : ''}` },
      { key: 'target', header: t('archive.columns.targetAccount'), render: (l) => (l.targetNumber === null ? t('archive.row.unmapped') : `${l.targetNumber} ${l.targetName ?? ''}`) },
      { key: 'debit', header: t('entry.debit'), numeric: true, render: (l) => (l.debitMinor === 0 ? '' : formatMoney(l.debitMinor, l.currency ?? 'CHF')) },
      { key: 'credit', header: t('entry.credit'), numeric: true, render: (l) => (l.creditMinor === 0 ? '' : formatMoney(l.creditMinor, l.currency ?? 'CHF')) },
    ],
    [t],
  );

  const loadPeriods = useCallback(async () => {
    const { body } = await client.call('gl_archive_periods', { workspaceId });
    if (isErr(body)) {
      if (body.error === 'permission_denied') setPeriodsDenied(true);
      return;
    }
    setPeriods(body.periods as ArchivePeriod[]);
  }, [client, workspaceId]);

  useEffect(() => {
    if (showPeriods && periods === null && !periodsDenied) void loadPeriods();
  }, [showPeriods, periods, periodsDenied, loadPeriods]);

  async function submitPurge() {
    purgeSeq.current += 1;
    const { body } = await client.call('gl_archive_purge', {
      workspaceId,
      periodFrom: purgeForm.from,
      periodTo: purgeForm.to,
      ...(optionalReason(purgeForm.reason) === undefined ? {} : { reason: optionalReason(purgeForm.reason) }),
      confirmed: true,
      idempotencyKey: `studio-purge-${workspaceId}-${purgeForm.from}-${purgeForm.to}-${purgeSeq.current}`,
    });
    if (isErr(body)) {
      if (body.error === 'retention_active') {
        setPurgeResult(
          t('archive.err.retentionActive', {
            until: formatDate(String(body.until ?? '')),
            statute: String(body.statutoryRef ?? 'OR 958f'),
          }),
        );
      } else if (body.error === 'permission_denied') {
        setPurgeResult(t('archive.err.purgeDenied'));
      } else {
        setPurgeResult(t('archive.err.purgeFailed', { code: String(body.error) }));
      }
      return;
    }
    setPurgeResult(t('archive.purge.done', { count: Number(body.purgedEntries ?? 0) }));
    setPeriods(null);
    void loadPeriods();
    void load(filters, 1);
  }

  if (archive.error?.error === 'permission_denied') return <PermissionDenied body={t('archive.requiresReadBooks')} />;
  if (archive.error !== undefined) return <ErrorBanner error={archive.error} onRetry={archive.reload} />;
  if (archive.loading || meta === null) return <Skeleton rows={5} height={40} />;

  const empty = meta.total === 0 && query.filters === EMPTY_FILTERS;
  if (empty && meta.provenance.system === null) {
    // No archive at all: name what the archive is and point at the plan's scope step.
    return (
      <EmptyState
        title={t('archive.empty')}
        hint={t('archive.emptyBody')}
        action={{ label: t('archive.emptyAction'), to: '/migration' }}
      />
    );
  }

  const pages = large ? Math.max(1, Math.ceil(meta.total / PAGE_SIZE)) : 1;

  return (
    <div className="journal-archive" data-testid="archive-tab">
      {/* Safeguard 1: always present, no dismiss control exists. */}
      <ProvenanceBand provenance={meta.provenance} />

      <form
        className="journal-filters panel"
        aria-label={t('archive.filters.legend')}
        onSubmit={(e) => {
          e.preventDefault();
          void load(filters, 1);
        }}
      >
        <label className="journal-field">
          {t('journal.filters.from')}
          <DateField draft value={filters.from || null} onChange={(iso) => setFilters((f) => ({ ...f, from: iso ?? '' }))} />
        </label>
        <label className="journal-field">
          {t('journal.filters.to')}
          <DateField draft value={filters.to || null} onChange={(iso) => setFilters((f) => ({ ...f, to: iso ?? '' }))} />
        </label>
        <label className="journal-field">
          {t('archive.filters.sourceAccount')}
          <input
            className="field"
            type="text"
            value={filters.sourceAccount}
            onChange={(e) => setFilters((f) => ({ ...f, sourceAccount: e.target.value }))}
          />
        </label>
        <label className="journal-field">
          {t('archive.filters.text')}
          <input className="field" type="text" value={filters.text} onChange={(e) => setFilters((f) => ({ ...f, text: e.target.value }))} />
        </label>
        {/* The archive query is a paged read over an imported archive, the one place an explicit
            apply is kept (K-16): ONE secondary, the reset and the periods toggle quiet beside it. */}
        <div className="journal-filter-actions">
          <button type="submit" className="btn btn--secondary btn--sm">
            {t('journal.filters.apply')}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => {
              setFilters(EMPTY_FILTERS);
              void load(EMPTY_FILTERS, 1);
            }}
          >
            {t('archive.query.clearFilters')}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            aria-expanded={showPeriods}
            onClick={() => setShowPeriods((s) => !s)}
          >
            {t('archive.periods.title')}
          </button>
        </div>
      </form>

      {showPeriods && (
        <section className="panel journal-archive-periods" aria-label={t('archive.periods.title')}>
          {periodsDenied ? (
            <PermissionDenied body={t('archive.requiresReadBooks')} />
          ) : periods === null ? (
            <Skeleton rows={3} height={28} />
          ) : (
            <>
              <div className="journal-archive-periods-head">
                <h2 className="journal-archive-subtitle">{t('archive.periods.title')}</h2>
                {/* The purge lives BEHIND the overflow, never beside the query (spec §6). */}
                <div className="journal-archive-overflow" ref={purgeAnchor}>
                  <OverflowMenu
                    label={t('archive.overflow')}
                    items={[
                      {
                        key: 'purge',
                        label: t('archive.purge.action'),
                        danger: true,
                        onSelect: () => setPurgeOpen(true),
                      },
                    ]}
                  />
                  <FloatingCard open={purgeOpen} anchorRef={purgeAnchor} cardRef={purgeRef} follow onDismiss={() => setPurgeOpen(false)} className="journal-archive-purge panel" role="group" aria-label={t('archive.purge.action')}>
                      <label className="journal-field">
                        {t('archive.purge.fromPeriod')}
                        <input
                          className="field"
                          type="text"
                          placeholder="YYYY-MM"
                          value={purgeForm.from}
                          onChange={(e) => setPurgeForm((f) => ({ ...f, from: e.target.value }))}
                        />
                      </label>
                      <label className="journal-field">
                        {t('archive.purge.toPeriod')}
                        <input
                          className="field"
                          type="text"
                          placeholder="YYYY-MM"
                          value={purgeForm.to}
                          onChange={(e) => setPurgeForm((f) => ({ ...f, to: e.target.value }))}
                        />
                      </label>
                      {askReason && (
                        <label className="journal-field">
                          {t('archive.purge.reason')}
                          <input
                            className="field"
                            type="text"
                            value={purgeForm.reason}
                            onChange={(e) => setPurgeForm((f) => ({ ...f, reason: e.target.value }))}
                          />
                        </label>
                      )}
                      <label className="journal-field">
                        {t('archive.purge.typeYear')}
                        <input
                          className="field"
                          type="text"
                          inputMode="numeric"
                          placeholder={purgeYear ?? 'YYYY'}
                          value={purgeForm.year}
                          onChange={(e) => setPurgeForm((f) => ({ ...f, year: e.target.value }))}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={purgeYear === null || purgeForm.year.trim() !== purgeYear}
                        onClick={() => void submitPurge()}
                      >
                        {t('archive.purge.confirm')}
                      </button>
                  </FloatingCard>
                </div>
              </div>
              {purgeResult !== null && (
                <p className="journal-archive-purge-result" role="status">
                  {purgeResult}
                </p>
              )}
              <PeriodsTable periods={periods} />
            </>
          )}
        </section>
      )}

      {meta.total === 0 ? (
        <EmptyState title={t('archive.query.noHits')} action={{ label: t('archive.query.clearFilters'), onClick: () => { setFilters(EMPTY_FILTERS); load(EMPTY_FILTERS, 1); } }} />
      ) : (
        <DataTable
          list={list}
          caption={t('archive.tab')}
          rowClassName={() => 'journal-archive-row'}
          /* Safeguard 3: a plain read-only expansion, not the live drawer. */
          expand={{
            openKey: openEntry,
            onOpenChange: setOpenEntry,
            label: (entry) => entry.sourceEntryId ?? formatDate(entry.date),
            render: (entry) => (
              <div className="journal-archive-detail">
                <ProvenanceBand provenance={meta.provenance} />
                <DataTable
                  tableId="archive-lines"
                  caption={entry.sourceEntryId ?? formatDate(entry.date)}
                  columns={lineColumns}
                  rows={entry.lines}
                  rowKey={(line) => String(entry.lines.indexOf(line))}
                  rowClassName={() => 'journal-archive-row'}
                />
              </div>
            ),
          }}
        />
      )}

      {pages > 1 && (
        <nav className="journal-archive-pager" aria-label={t('archive.pager')}>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={query.page <= 1}
            onClick={() => void load(filters, query.page - 1)}
          >
            {t('archive.pagerPrev')}
          </button>
          <span>
            {t('archive.pagerPage', { page: query.page, pages })}
          </span>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={query.page >= pages}
            onClick={() => void load(filters, query.page + 1)}
          >
            {t('archive.pagerNext')}
          </button>
        </nav>
      )}
    </div>
  );
}
