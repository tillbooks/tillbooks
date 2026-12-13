/**
 * A34 / Q01 to Q05, the Lohn page on the Personal route, built to the owner's layout pick of 25.11.2026.
 *
 * A "Monate mit Zeile" (the default): four tabs, Lohnmonate, Abrechnungen, Lohnstammdaten, Lohnjahr. A wage
 * month is one row (its run kind, its state, the booked wage cost and what was paid out); it opens UNDER its
 * row with the four steps one below the other: Übergabe, Lohndatei, Buchung (Soll and Haben as booked by hand)
 * and Nettolöhne. C "Monate links, Monat rechts" (the person setting `payroll.page_layout`, in the page gear's
 * "Seite zeigen als"): the year in four figures on top, the months on the left, the chosen month on the right
 * with the same four steps. Both layouts read the same engine verbs; the view changes nothing in the books.
 *
 * TILL computes no wage. The provider's file arrives through the head's "Lohndatei" (upload, the column
 * mapping, the preview of the ONE balanced entry, then Buchen, the brass posting act); `wage_journal_post`
 * posts nothing without `confirm` (P8). A standing journal is reversed from its month's Buchung step
 * (D171, an alertdialog with the consequence line; D204: no reason unless the workspace asks for one).
 *
 * THE GATES HERE ARE A CONVENIENCE, NOT THE ENFORCEMENT: the engine refuses what an actor may not do, this
 * page only pre-hides it and says a refusal in words. Per-person pay (the net-pay transfers) needs
 * `hr.payroll`, the master data's sensitive fields `hr.sensitive`, exactly as the engine gates them.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, formatMoney } from '../../i18n';
import { formatCalendar, formatMonth } from '../../lib/format';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { EmptyState, ErrorBanner, refusalText } from '../../components/states';
import { FileDrop } from '../../components/FileDrop';
import { Status, type StatusKind } from '../../components/Status';
import { Modal } from '../../components/Modal';
import { Tabs } from '../../components/Tabs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { VOCABULARY } from '../../components/icons';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { PayrollColumnMap, csvHeaders, type ColumnMapChoice } from './PayrollColumnMap';
import { PayrollReports, yearOf, type Year } from './PayrollReports';
import { PayrollSettlements } from './PayrollSettlements';
import { PayrollProfile } from './PayrollProfile';
import { PayrollNetPay, asRun, useCanPayroll, type Run } from './PayrollNetPay';
import { bookThisMonth, bookThisMonthNumber, bookThisYear, bookToday } from '../../lib/bookDay';

const newKey = () => crypto.randomUUID();
// The confirm's role, passed as a value the way LandedCosts does (the modal-role guard reads literals).
const ALERT_DIALOG = 'alertdialog' as const;
const AddGlyph = VOCABULARY.add.glyph;
const chf = (rappen: number): string => formatMoney(rappen, 'CHF');

/** D173 (owner Q12): the run kinds of a wage journal, the engine's `WAGE_RUN_KINDS`. */
const RUN_KINDS = ['regular', 'bonus', 'thirteenth', 'correction'] as const;
type RunKind = (typeof RUN_KINDS)[number];

/** The page's four views: the tabs of layout A, the same four in C under the year's figures. */
export type PayrollView = 'month' | 'settle' | 'people' | 'year';
const VIEWS: readonly PayrollView[] = ['month', 'settle', 'people', 'year'];

/** The two layouts of `payroll.page_layout` (owner pick 25.11.2026: A `rows` is the default). */
export type PayrollLayout = 'rows' | 'split';

interface HandoffRow {
  type: 'export' | 'posting';
  id: string;
  createdAt: string;
  mutationCount?: number;
  ahvIncluded?: boolean;
  entryDate?: string;
  wageMonth?: string;
  postedEntryId?: string;
  /** D171: the mirror that reversed this posting (derived by the engine from the ledger), or null. */
  reversalEntryId?: string | null;
  /** D173: the posting's run kind (legacy postings read 'regular'). */
  runKind?: string;
  lineCount?: number;
}

/** One wage month as the page shows it: a posting with what the year and the net-pay runs say about it. */
interface MonthRow {
  id: string;
  wageMonth: string;
  entryDate: string;
  runKind: string;
  postedEntryId: string;
  reversed: boolean;
  createdAt: string;
  lineCount: number | null;
  wageCostRappen: number | null;
  run: Run | null;
  exportBefore: HandoffRow | null;
}

interface PreviewLine {
  accountNumber: string;
  debitMinor: number;
  creditMinor: number;
}
interface Preview {
  fileRef: string;
  entryDate: string;
  lines: PreviewLine[];
  totalDebitMinor: number;
  balanced: boolean;
  /** D173: the month whose wage journal already stands (from the engine's `warnings[]`), or null. */
  standingMonth: string | null;
  /** Q01 lo-use-line-text: the exact text the entry will carry. */
  entryDescription: string;
  /** Q05: the column mapping the preview ran with, sent again with the posting. */
  choice: ColumnMapChoice;
}

interface Account { number: string; name: string }

/** D173: the month named by the engine's `month_already_posted` warning, if any. */
function warnedMonth(body: Record<string, unknown>): string | null {
  const list = body.warnings;
  if (!Array.isArray(list)) return null;
  const w = list.find((x) => typeof x === 'object' && x !== null && (x as Record<string, unknown>).code === 'month_already_posted') as
    | Record<string, unknown>
    | undefined;
  return w !== undefined && typeof w.month === 'string' ? w.month : null;
}

function handoffRows(body: unknown): HandoffRow[] {
  if (body === null || typeof body !== 'object') return [];
  const list = (body as Record<string, unknown>).handoffs;
  return (Array.isArray(list) ? (list as Record<string, unknown>[]) : []).map((r) => ({
    type: r.type === 'posting' ? 'posting' : 'export',
    id: String(r.id),
    createdAt: String(r.createdAt ?? ''),
    mutationCount: typeof r.mutationCount === 'number' ? r.mutationCount : undefined,
    ahvIncluded: typeof r.ahvIncluded === 'boolean' ? r.ahvIncluded : undefined,
    entryDate: typeof r.entryDate === 'string' ? r.entryDate : undefined,
    wageMonth: typeof r.wageMonth === 'string' ? r.wageMonth : undefined,
    postedEntryId: typeof r.postedEntryId === 'string' ? r.postedEntryId : undefined,
    reversalEntryId: typeof r.reversalEntryId === 'string' ? r.reversalEntryId : null,
    runKind: typeof r.runKind === 'string' ? r.runKind : undefined,
    lineCount: typeof r.lineCount === 'number' ? r.lineCount : undefined,
  }));
}

/** Q05: read a file as text (its header line feeds the column mapping step). */
function fileToText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(file);
  });
}

/** Read a file to base64 via FileReader (data-URL), which both the browser and jsdom implement. */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.onload = () => {
      const result = String(reader.result);
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

/** A month's state, glyph AND words (never colour alone): reversed, paid, or booked with the payment open. */
function stateOf(r: MonthRow): { kind: StatusKind; key: 'reversed' | 'paid' | 'booked' } {
  if (r.reversed) return { kind: 'inactive', key: 'reversed' };
  if (r.run !== null && r.run.status !== 'reversed') return { kind: 'success', key: 'paid' };
  return { kind: 'pending', key: 'booked' };
}

/** Newest wage month first; inside a month the regular run first, then the others by date. */
function byMonth(a: MonthRow, b: MonthRow): number {
  if (a.wageMonth !== b.wageMonth) return b.wageMonth.localeCompare(a.wageMonth);
  if ((a.runKind === 'regular') !== (b.runKind === 'regular')) return a.runKind === 'regular' ? -1 : 1;
  return b.createdAt.localeCompare(a.createdAt);
}

export interface PayrollPageHandle {
  /** The head's "Lohndatei": open the upload above the months, optionally for one wage month. */
  openImport: (month?: string) => void;
  /** The head's export icon: the master data for the payroll provider (a local artifact, OP4). */
  exportHandoff: () => void;
}

/**
 * The head tools of the Lohn page, drawn in the Personal header while the Lohn tab is open: the export of the
 * master data (an icon, its words on hover), the page gear with "Seite zeigen als", and "Lohndatei".
 */
export function PayrollTools({ page }: { page: () => PayrollPageHandle | null }) {
  const { t } = useI18n();
  const canManage = useCan('hr.manage');
  const canPost = useCan('post');
  return (
    <>
      <IconButton
        icon="download"
        name={t('payroll.export.cta')}
        context={canManage ? t('payroll.oss.note') : t('payroll.requiresManage')}
        disabled={!canManage}
        onClick={() => page()?.exportHandoff()}
      />
      <PageViewMenu keys={['payroll.page_layout']} allHref="/my-settings?area=payroll" />
      <button
        type="button"
        className="btn btn--secondary"
        disabled={!canPost}
        title={canPost ? undefined : t('payroll.requiresPost')}
        onClick={() => page()?.openImport()}
      >
        <AddGlyph size={16} aria-hidden="true" />
        {t('payroll.page.import')}
      </button>
    </>
  );
}

export const PayrollPage = forwardRef<PayrollPageHandle, { view: PayrollView; onView: (view: PayrollView) => void; onPeople?: () => void }>(
  function PayrollPage({ view, onView, onPeople }, ref) {
    const { t, locale } = useI18n();
    const client = useClient();
    const workspaceId = useWorkspaceId();
    const canPost = useCan('post');
    const canRead = useCan('hr.read');
    const canPayroll = useCanPayroll();
    const [layoutPref] = usePref<string>('payroll.page_layout');
    const layout: PayrollLayout = layoutPref === 'split' ? 'split' : 'rows';

    const [history, setHistory] = useState<HandoffRow[]>([]);
    const [runs, setRuns] = useState<Run[]>([]);
    const [years, setYears] = useState<Record<number, Year>>({});
    const [accounts, setAccounts] = useState<Record<string, Account>>({});
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [open, setOpen] = useState<string | null>(null);
    const [exportNote, setExportNote] = useState<{ ahvIncluded: boolean } | null>(null);
    const [exportError, setExportError] = useState<Err | null>(null);
    const [importOpen, setImportOpen] = useState(false);
    const [importMonth, setImportMonth] = useState<string | null>(null);
    // D171: the posting a person is about to reverse, an optional note, and what came of it.
    const [reversing, setReversing] = useState<MonthRow | null>(null);
    const [reverseReason, setReverseReason] = useState('');
    const [reverseError, setReverseError] = useState<Err | null>(null);
    const [reversedNote, setReversedNote] = useState(false);
    const askReason = useAskReason();
    const thisYear = bookThisYear();
    const [yearC, setYearC] = useState(thisYear);

    const load = useCallback(async () => {
      if (workspaceId === null) { setLoading(false); return; }
      setLoading(true);
      setFailed(false);
      const res = await client.call('list_payroll_handoffs', { workspaceId });
      if (isErr(res.body)) { setFailed(true); setLoading(false); return; }
      const list = handoffRows(res.body);
      setHistory(list);
      setLoading(false);
      // The year figures and the paid runs ride beside the list, never in front of it: a refused or failed
      // read costs its column and nothing else.
      if (canPayroll) {
        void client.call('list_payroll_net_pay_runs', { workspaceId }).then(({ body }) => {
          if (isErr(body)) return;
          const r = (body as Record<string, unknown>).runs;
          setRuns((Array.isArray(r) ? r : []).map(asRun));
        });
      }
      if (canRead) {
        const wanted = new Set<number>([thisYear]);
        for (const h of list) if (h.type === 'posting' && h.entryDate !== undefined) wanted.add(Number((h.wageMonth ?? h.entryDate).slice(0, 4)));
        void Promise.all(
          [...wanted].filter((y) => Number.isFinite(y)).map((year) =>
            client.call('payroll_year', { workspaceId, year }).then(({ body }) => (isErr(body) ? null : ([year, yearOf(body)] as const))),
          ),
        ).then((answers) => {
          const next: Record<number, Year> = {};
          for (const a of answers) if (a !== null) next[a[0]] = a[1];
          setYears(next);
        });
      }
    }, [client, workspaceId, canPayroll, canRead, thisYear]);

    useEffect(() => { void load(); }, [load]);

    // The account names for the Buchung step, read once.
    useEffect(() => {
      if (workspaceId === null) return undefined;
      let live = true;
      void client.call('list_accounts', { workspaceId }).then(({ body }) => {
        if (!live || isErr(body)) return;
        const list = (body as Record<string, unknown>).accounts;
        const map: Record<string, Account> = {};
        for (const raw of Array.isArray(list) ? list : []) {
          const a = raw as Record<string, unknown>;
          map[String(a.id)] = { number: String(a.number ?? ''), name: String(a.name ?? '') };
        }
        setAccounts(map);
      });
      return () => { live = false; };
    }, [client, workspaceId]);

    const doExport = useCallback(async () => {
      if (workspaceId === null) return;
      setExportError(null);
      setExportNote(null);
      const res = await client.call('payroll_handoff_export', { workspaceId, format: 'json', idempotencyKey: newKey() });
      if (isErr(res.body)) { setExportError(res.body); return; }
      setExportNote({ ahvIncluded: (res.body as Record<string, unknown>).ahvIncluded === true });
      await load();
    }, [client, workspaceId, load]);

    useImperativeHandle(ref, () => ({
      openImport: (month?: string) => { setImportMonth(month ?? null); setImportOpen(true); },
      exportHandoff: () => void doExport(),
    }), [doExport]);

    const wageCost = useMemo(() => {
      const map = new Map<string, number>();
      for (const y of Object.values(years)) for (const m of y.months) for (const e of m.entries) map.set(e.wageJournalPostId, e.wageCostRappen);
      return map;
    }, [years]);

    const rows: MonthRow[] = useMemo(() => {
      const exports = history.filter((h) => h.type === 'export');
      return history
        .filter((h) => h.type === 'posting')
        .map((h) => {
          const wageMonth = h.wageMonth ?? (h.entryDate ?? '').slice(0, 7);
          const reversed = (h.reversalEntryId ?? null) !== null;
          const runKind = h.runKind ?? 'regular';
          return {
            id: h.id,
            wageMonth,
            entryDate: h.entryDate ?? '',
            runKind,
            postedEntryId: h.postedEntryId ?? '',
            reversed,
            createdAt: h.createdAt,
            lineCount: h.lineCount ?? null,
            wageCostRappen: wageCost.get(h.id) ?? null,
            // A run pays the month's regular journal; a reversed journal shows no payment of its own.
            run: runKind === 'regular' && !reversed ? (runs.find((r) => r.runMonth === wageMonth && r.status !== 'reversed') ?? null) : null,
            exportBefore: exports.find((e) => e.createdAt <= h.createdAt) ?? null,
          };
        })
        .sort(byMonth);
    }, [history, runs, wageCost]);

    const confirmReverse = useCallback(async () => {
      if (workspaceId === null || reversing === null) return;
      const wageJournalPostId = reversing.id;
      const reason = optionalReason(reverseReason);
      setReversing(null);
      setReverseError(null);
      setReversedNote(false);
      const res = await client.call('wage_journal_reverse', { workspaceId, wageJournalPostId, ...(reason === undefined ? {} : { reason }), idempotencyKey: newKey() });
      setReverseReason('');
      if (isErr(res.body)) setReverseError(res.body);
      else setReversedNote(true);
      await load();
    }, [client, workspaceId, reversing, reverseReason, load]);

    const words = {
      kind: (k: string) => t(`payroll.runKind.${k}`),
      month: (m: string) => formatMonth(m, locale),
    };

    const detail = (r: MonthRow) => (
      <MonthDetail
        row={r}
        accounts={accounts}
        canPost={canPost}
        onReverse={() => { setReverseReason(''); setReversing(r); }}
        onPaid={() => void load()}
      />
    );

    const openImport = (month?: string) => { setImportMonth(month ?? null); setImportOpen(true); };

    const columns: DataTableColumn<MonthRow>[] = [
      { key: 'month', header: t('payroll.page.col.month'), rowHeader: true, render: (r) => words.month(r.wageMonth) },
      { key: 'kind', header: t('payroll.page.col.kind'), render: (r) => <span className="payroll-dim">{words.kind(r.runKind)}</span> },
      { key: 'state', header: t('payroll.page.col.state'), render: (r) => { const s = stateOf(r); return <Status kind={s.kind} label={t(`payroll.page.state.${s.key}`)} />; } },
      { key: 'cost', header: t('payroll.page.col.cost'), numeric: true, render: (r) => (r.wageCostRappen === null ? '' : chf(r.wageCostRappen)) },
      ...(canPayroll
        ? [{ key: 'paid', header: t('payroll.page.col.paid'), numeric: true, render: (r: MonthRow) => (r.run === null ? <span className="payroll-dim">–</span> : chf(r.run.fileTotalMinor)) }]
        : []),
    ];

    const monthsEmpty = (
      <EmptyState
        title={t('payroll.page.empty.title')}
        hint={t('payroll.page.empty.hint')}
        action={canPost ? { label: t('payroll.import.cta'), onClick: () => openImport() } : undefined}
      />
    );

    const monthList = failed ? (
      <ErrorBanner context="read" message={t('payroll.err.load')} onRetry={() => void load()} />
    ) : (
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        loading={loading}
        caption={t('payroll.page.tab.month')}
        skeletonRows={3}
        emptyState={monthsEmpty}
        expand={{ render: detail, label: (r) => t('payroll.page.rowLabel', { month: words.month(r.wageMonth) }), openKey: open, onOpenChange: setOpen }}
      />
    );

    const content: Record<PayrollView, () => ReactNode> = {
      month: () =>
        layout === 'split' ? (
          <MonthSplit rows={rows} year={yearC} loading={loading} failed={failed} onRetry={() => void load()} detail={detail} canPost={canPost} onImport={openImport} />
        ) : (
          monthList
        ),
      settle: () => <PayrollSettlements />,
      people: () => <PayrollProfile onAddPeople={onPeople} />,
      year: () => <PayrollReports onImport={canPost ? () => openImport() : undefined} />,
    };

    return (
      <div className={`hr-panel payroll payroll-page payroll-page--${layout}`} data-layout={layout}>
        {exportError !== null && <ErrorBanner error={exportError} message={refusalText(t, exportError, { own: 'payroll.err' })} />}
        {exportNote !== null && (
          <p className="hr-hint" role="status">
            <Status kind={exportNote.ahvIncluded ? 'success' : 'inactive'} label={exportNote.ahvIncluded ? t('payroll.export.done') : t('payroll.export.noAhv')} />
          </p>
        )}
        {reverseError !== null && <ErrorBanner error={reverseError} message={refusalText(t, reverseError, { own: 'payroll.reverse.err' })} />}
        {reversedNote && <p className="hr-hint" role="status">{t('payroll.reverse.done')}</p>}

        {layout === 'split' && (
          <YearFigures
            year={yearC}
            years={[...new Set([thisYear, ...Object.keys(years).map(Number)])].sort((a, b) => b - a)}
            onYear={setYearC}
            data={years[yearC] ?? null}
            rows={rows}
            canPayroll={canPayroll}
          />
        )}

        {importOpen && (
          <WageImport
            month={importMonth}
            onClose={() => setImportOpen(false)}
            onPosted={() => { void load(); }}
          />
        )}

        <Tabs
          label={t('hr.tab.lohn')}
          activeId={view}
          onChange={(id) => onView(VIEWS.includes(id as PayrollView) ? (id as PayrollView) : 'month')}
          tabs={VIEWS.map((id) => ({ id, label: id === 'month' && !loading ? `${t('payroll.page.tab.month')} ${rows.length}` : t(`payroll.page.tab.${id}`) }))}
        >
          <div className="payroll-tabpanel">{content[view]()}</div>
        </Tabs>

        <Modal
          open={reversing !== null}
          onClose={() => setReversing(null)}
          role={ALERT_DIALOG}
          title={t('payroll.reverse.title', { date: reversing === null ? '' : formatCalendar(reversing.entryDate) })}
          closeLabel={t('payroll.reverse.cancel')}
          describedById="payroll-reverse-body"
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setReversing(null)}>
                {t('payroll.reverse.cancel')}
              </button>
              <button type="button" className="btn btn--danger" onClick={() => void confirmReverse()}>
                {t('payroll.reverse.confirm')}
              </button>
            </>
          }
        >
          <div id="payroll-reverse-body">
            <p>{t('payroll.reverse.body')}</p>
            <ConsequenceLine verb="wage_journal_reverse" />
            {askReason && (
              <Field label={t('payroll.reverse.reason')}>
                <input className="field" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} />
              </Field>
            )}
          </div>
        </Modal>
      </div>
    );
  },
);

/** One section of an open month: its number and title, a check once the step is done. */
function Step({ title, done, children }: { title: string; done: boolean; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section className="payroll-step" data-done={done ? '' : undefined}>
      <h3 className="payroll-step-head">
        <Status kind={done ? 'success' : 'pending'} label={title} />
        <span className="visually-hidden">{done ? t('payroll.page.step.done') : t('payroll.page.step.open')}</span>
      </h3>
      {children}
    </section>
  );
}

interface EntryLine { account: string; debit: number; credit: number }

/** An open wage month: Übergabe, Lohndatei, Buchung, Nettolöhne, one below the other. */
function MonthDetail({ row, accounts, canPost, onReverse, onPaid }: {
  row: MonthRow;
  accounts: Record<string, Account>;
  canPost: boolean;
  onReverse: () => void;
  onPaid: () => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [lines, setLines] = useState<EntryLine[] | null>(null);
  const [linesFailed, setLinesFailed] = useState(false);

  useEffect(() => {
    if (workspaceId === null || row.postedEntryId === '') return undefined;
    let live = true;
    void client.call('get_entry', { workspaceId, entryId: row.postedEntryId }).then(({ body }) => {
      if (!live) return;
      if (isErr(body)) { setLinesFailed(true); return; }
      const list = (body as Record<string, unknown>).lines;
      setLines(
        (Array.isArray(list) ? list : []).map((raw) => {
          const l = raw as Record<string, unknown>;
          const base = (v: unknown, w: unknown) => (typeof v === 'number' ? v : typeof w === 'number' ? w : 0);
          return { account: String(l.account ?? ''), debit: base(l.baseDebit, l.debit), credit: base(l.baseCredit, l.credit) };
        }),
      );
    });
    return () => { live = false; };
  }, [client, workspaceId, row.postedEntryId]);

  const accountWords = (id: string) => {
    const a = accounts[id];
    return a === undefined ? id : `${a.number} ${a.name}`.trim();
  };
  const ex = row.exportBefore;
  const totalDebit = (lines ?? []).reduce((s, l) => s + l.debit, 0);
  const totalCredit = (lines ?? []).reduce((s, l) => s + l.credit, 0);

  return (
    <div className="payroll-month">
      <Step title={t('payroll.page.step.handoff')} done={ex !== null}>
        <p className="payroll-step-meta">
          {ex === null ? (
            t('payroll.page.handoff.none')
          ) : (
            <>
              {formatCalendar(ex.createdAt)}{' · '}
              {t('payroll.export.mutations', { count: String(ex.mutationCount ?? 0) })}{' · '}
              <Status kind={ex.ahvIncluded ? 'success' : 'inactive'} label={ex.ahvIncluded ? t('payroll.export.withAhv') : t('payroll.export.noAhv')} />
            </>
          )}
        </p>
      </Step>
      <Step title={t('payroll.page.step.file')} done>
        <p className="payroll-step-meta">
          {row.lineCount === null ? t('payroll.page.file.one') : t('payroll.page.file.lines', { count: String(row.lineCount) })}
        </p>
      </Step>
      <Step title={t('payroll.page.step.book', { date: formatCalendar(row.entryDate), kind: t(`payroll.runKind.${row.runKind}`) })} done>
        {linesFailed ? (
          <p className="payroll-step-meta">{t('payroll.page.book.entry', { entry: row.postedEntryId })}</p>
        ) : (
          <div className="payroll-book" role="table" aria-label={t('payroll.import.title')}>
            <div role="row" className="payroll-book-head">
              <span role="columnheader">{t('payroll.preview.account')}</span>
              <span role="columnheader" className="t-num">{t('payroll.preview.debit')}</span>
              <span role="columnheader" className="t-num">{t('payroll.preview.credit')}</span>
            </div>
            {(lines ?? []).map((l, i) => (
              <div role="row" key={i}>
                <span role="cell" className="payroll-book-acc" title={accountWords(l.account)}>{accountWords(l.account)}</span>
                <span role="cell" className="t-num">{l.debit > 0 ? chf(l.debit) : ''}</span>
                <span role="cell" className="t-num">{l.credit > 0 ? chf(l.credit) : ''}</span>
              </div>
            ))}
            {lines !== null && (
              <div role="row" className="payroll-book-sum">
                <span role="cell">{t('netpay.col.total')}</span>
                <span role="cell" className="t-num">{chf(totalDebit)}</span>
                <span role="cell" className="t-num">{chf(totalCredit)}</span>
              </div>
            )}
          </div>
        )}
        <div className="payroll-step-row">
          {row.reversed ? (
            <Status kind="inactive" label={t('payroll.history.reversed')} />
          ) : canPost ? (
            <button type="button" className="btn btn--ghost btn--sm payroll-reverse" onClick={onReverse}>
              {t('payroll.reverse.action')}
            </button>
          ) : null}
        </div>
      </Step>
      {row.runKind === 'regular' && !row.reversed && (
        <Step title={t('payroll.page.step.net')} done={row.run !== null}>
          <PayrollNetPay runMonth={row.wageMonth} run={row.run} onPaid={onPaid} />
        </Step>
      )}
    </div>
  );
}

/** Layout C: the year's four figures above the months. */
function YearFigures({ year, years, onYear, data, rows, canPayroll }: {
  year: number;
  years: number[];
  onYear: (year: number) => void;
  data: Year | null;
  rows: MonthRow[];
  canPayroll: boolean;
}) {
  const { t } = useI18n();
  const inYear = rows.filter((r) => r.wageMonth.startsWith(`${year}-`));
  const cost = data === null ? null : data.months.reduce((s, m) => s + m.wageCostRappen, 0);
  const paid = inYear.reduce((s, r) => s + (r.run === null ? 0 : r.run.fileTotalMinor), 0);
  const thisYear = bookThisYear();
  const last = year < thisYear ? 12 : year === thisYear ? bookThisMonthNumber() : 0;
  let notBooked = 0;
  for (let m = 1; m <= last; m++) {
    const key = `${year}-${String(m).padStart(2, '0')}`;
    if (!inYear.some((r) => r.wageMonth === key && r.runKind === 'regular' && !r.reversed)) notBooked += 1;
  }
  const recon = data?.recon;
  return (
    <div className="payroll-kpis-wrap">
      <div className="payroll-kpis" role="group" aria-label={t('payroll.page.kpi.label', { year: String(year) })}>
        <div className="payroll-kpi"><span className="payroll-kpi-k">{t('payroll.page.kpi.cost', { year: String(year) })}</span><span className="payroll-kpi-v t-num">{cost === null ? '' : chf(cost)}</span></div>
        {canPayroll && <div className="payroll-kpi"><span className="payroll-kpi-k">{t('payroll.page.kpi.paid')}</span><span className="payroll-kpi-v t-num">{chf(paid)}</span></div>}
        <div className="payroll-kpi">
          <span className="payroll-kpi-k">{t('payroll.reports.recon')}</span>
          <span className="payroll-kpi-v">
            {recon === undefined ? '' : recon.differenceRappen === null ? (
              <Status kind="pending" label={t('payroll.reports.notDeclared')} />
            ) : recon.differenceRappen === 0 ? (
              <Status kind="success" label={t('payroll.reports.match')} />
            ) : (
              <Status kind="warn" label={t('payroll.reports.diff', { amount: chf(recon.differenceRappen) })} />
            )}
          </span>
        </div>
        <div className="payroll-kpi"><span className="payroll-kpi-k">{t('payroll.page.kpi.open')}</span><span className="payroll-kpi-v t-num">{notBooked}</span></div>
      </div>
      {years.length > 1 && <Select value={String(year)} onChange={(v) => onYear(Number(v))} options={years.map((y) => ({ value: String(y), label: String(y) }))} ariaLabel={t('payroll.reports.year')} />}
    </div>
  );
}

/** Layout C: the twelve months on the left (their state and what was paid), the chosen month on the right. */
function MonthSplit({ rows, year, loading, failed, onRetry, detail, canPost, onImport }: {
  rows: MonthRow[];
  year: number;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  detail: (r: MonthRow) => ReactNode;
  canPost: boolean;
  onImport: (month?: string) => void;
}) {
  const { t, locale } = useI18n();
  const inYear = rows.filter((r) => r.wageMonth.startsWith(`${year}-`));
  // Each month once (its regular run, the standing one first), the other runs of a month right after it.
  const slots: { key: string; month: string; row: MonthRow | null }[] = [];
  for (let m = 12; m >= 1; m--) {
    const month = `${year}-${String(m).padStart(2, '0')}`;
    const of = inYear.filter((r) => r.wageMonth === month);
    const regular = of.filter((r) => r.runKind === 'regular').sort((a, b) => Number(a.reversed) - Number(b.reversed))[0] ?? null;
    slots.push({ key: regular?.id ?? `empty:${month}`, month, row: regular });
    for (const r of of) if (r !== regular) slots.push({ key: r.id, month, row: r });
  }
  const firstBooked = slots.find((s) => s.row !== null);
  const [chosen, setChosen] = useState<string | null>(null);
  const current = slots.find((s) => s.key === chosen) ?? firstBooked ?? slots.find((s) => s.month === bookThisMonth()) ?? slots[slots.length - 1]!;

  if (failed) return <ErrorBanner context="read" message={t('payroll.err.load')} onRetry={onRetry} />;

  const label = (s: (typeof slots)[number]) => {
    const name = formatMonth(s.month, locale);
    return s.row !== null && s.row.runKind !== 'regular' ? `${name}, ${t(`payroll.runKind.${s.row.runKind}`)}` : name;
  };
  const stateWords = (s: (typeof slots)[number]) => (s.row === null ? t('payroll.page.state.none') : t(`payroll.page.state.${stateOf(s.row).key}`));

  return (
    <div className="payroll-split">
      <div className="payroll-strip" role="list" aria-label={t('payroll.page.strip', { year: String(year) })}>
        {slots.map((s) => (
          <div role="listitem" key={s.key}>
            <button
              type="button"
              className="payroll-strip-item"
              aria-pressed={s.key === current.key}
              aria-label={`${label(s)}, ${stateWords(s)}`}
              title={stateWords(s)}
              onClick={() => setChosen(s.key)}
            >
              <Status kind={s.row === null ? 'neutral' : stateOf(s.row).kind} label={label(s)} />
              <span className="payroll-strip-n t-num">{s.row === null ? '' : s.row.run !== null ? chf(s.row.run.fileTotalMinor) : s.row.wageCostRappen === null ? '' : chf(s.row.wageCostRappen)}</span>
            </button>
          </div>
        ))}
      </div>
      <div className="payroll-split-month">
        <div className="payroll-split-head">
          <h2>{label(current)}</h2>
          {current.row !== null && <Status kind={stateOf(current.row).kind} label={t(`payroll.page.state.${stateOf(current.row).key}`)} />}
        </div>
        {loading ? null : current.row === null ? (
          <EmptyState
            title={t('payroll.page.month.empty', { month: formatMonth(current.month, locale) })}
            hint={t('payroll.page.empty.hint')}
            action={canPost ? { label: t('payroll.import.cta'), onClick: () => onImport(current.month) } : undefined}
          />
        ) : (
          detail(current.row)
        )}
      </div>
    </div>
  );
}

/**
 * The head's "Lohndatei": the date and run kind, the upload, the column mapping step (PayrollColumnMap), the
 * preview of the one balanced entry and Buchen (brass, the posting act). It opens above the months and closes
 * once the journal is booked.
 */
function WageImport({ month, onClose, onPosted }: { month: string | null; onClose: () => void; onPosted: () => void }) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canPost = useCan('post');
  const askReason = useAskReason();

  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [entryDate, setEntryDate] = useState(month === null ? '' : `${month}-25`);
  // D173 (owner Q8): a supplementary posting skips the month guard for this one call (audited; D204: no reason).
  const [supplementary, setSupplementary] = useState(false);
  // D173 (owner Q12): the run kind, default regular; only a regular run meets the month guard.
  const [runKind, setRunKind] = useState<RunKind>('regular');
  const [runKindReason, setRunKindReason] = useState('');
  const [supplementaryReason, setSupplementaryReason] = useState('');
  const [postedWarnMonth, setPostedWarnMonth] = useState<string | null>(null);
  // Q05: the uploaded file waits here while the column mapping step decides (PayrollColumnMap).
  const [pending, setPending] = useState<{ file: File; headers: string[] } | null>(null);

  useEffect(() => { if (month !== null) setEntryDate(`${month}-25`); }, [month]);

  const onFile = useCallback(async (file: File | undefined) => {
    if (workspaceId === null || file === undefined) return;
    setError(null);
    setPreview(null);
    setPostedWarnMonth(null);
    setPending({ file, headers: csvHeaders(await fileToText(file)) });
  }, [workspaceId]);

  const runPreview = useCallback(async (file: File, choice: ColumnMapChoice) => {
    if (workspaceId === null) return;
    setBusy(true);
    // Q01 lo-use-file-gate: the wage file is stored under its gated record (hr.manage), never as a plain file.
    const up = await client.call('wage_file_upload', { workspaceId, contentBase64: await fileToBase64(file), filename: file.name, idempotencyKey: newKey() });
    if (isErr(up.body)) { setBusy(false); setError(up.body); return; }
    const fileRef = String((up.body as Record<string, unknown>).fileRef);
    const date = entryDate === '' ? bookToday() : entryDate;
    const pv = await client.call('wage_journal_post', {
      workspaceId, fileRef, entryDate: date, runKind,
      ...(runKind !== 'regular' && runKindReason.trim() !== '' ? { runKindReason } : {}),
      ...choice,
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(pv.body)) { setError(pv.body); return; }
    const body = pv.body as Record<string, unknown>;
    const p = body.preview as Record<string, unknown> | undefined;
    if (p === undefined) return;
    setPreview({
      fileRef,
      entryDate: date,
      totalDebitMinor: Number(p.totalDebitMinor ?? 0),
      balanced: p.balanced === true,
      standingMonth: warnedMonth(body),
      entryDescription: typeof p.entryDescription === 'string' ? p.entryDescription : '',
      choice,
      lines: (Array.isArray(p.lines) ? p.lines : []).map((l) => {
        const line = l as Record<string, unknown>;
        return { accountNumber: String(line.accountNumber ?? ''), debitMinor: Number(line.debitMinor ?? 0), creditMinor: Number(line.creditMinor ?? 0) };
      }),
    });
  }, [client, workspaceId, entryDate, runKind, runKindReason]);

  const applyMap = useCallback((choice: ColumnMapChoice) => {
    const waiting = pending;
    setPending(null);
    if (waiting !== null) void runPreview(waiting.file, choice);
  }, [pending, runPreview]);
  const cancelMap = useCallback(() => setPending(null), []);

  const post = useCallback(async () => {
    if (workspaceId === null || preview === null) return;
    setError(null);
    setBusy(true);
    const res = await client.call('wage_journal_post', {
      workspaceId,
      fileRef: preview.fileRef,
      entryDate: preview.entryDate,
      confirm: true,
      runKind,
      ...preview.choice,
      ...(runKind !== 'regular' && runKindReason.trim() !== '' ? { runKindReason } : {}),
      ...(supplementary ? { supplementary: true, ...(supplementaryReason.trim() === '' ? {} : { supplementaryReason: supplementaryReason.trim() }) } : {}),
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) { setError(res.body); return; }
    const warned = warnedMonth(res.body as Record<string, unknown>);
    setPostedWarnMonth(warned);
    setPreview(null);
    setSupplementary(false);
    setSupplementaryReason('');
    setRunKind('regular');
    setRunKindReason('');
    onPosted();
    if (warned === null) onClose();
  }, [client, workspaceId, preview, supplementary, supplementaryReason, runKind, runKindReason, onPosted, onClose]);

  const previewColumns: DataTableColumn<PreviewLine & { rowIndex: number }>[] = [
    { key: 'account', header: t('payroll.preview.account'), render: (l) => l.accountNumber },
    { key: 'debit', header: t('payroll.preview.debit'), numeric: true, render: (l) => (l.debitMinor > 0 ? chf(l.debitMinor) : '') },
    { key: 'credit', header: t('payroll.preview.credit'), numeric: true, render: (l) => (l.creditMinor > 0 ? chf(l.creditMinor) : '') },
  ];

  return (
    <section className="payroll-card payroll-import" aria-labelledby="payroll-import-h">
      <div className="payroll-card-head">
        <h2 id="payroll-import-h">{t('payroll.page.import')}</h2>
        <span className="payroll-spacer" />
        <IconButton icon="close" small context={t('payroll.page.import')} onClick={onClose} />
      </div>
      {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'payroll.err' })} />}
      <div className="payroll-step-row">
        <Field label={t('payroll.import.date')}>
          <input className="field" type="date" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} aria-label={t('payroll.import.date')} />
        </Field>
        <Field label={t('payroll.runKind.label')}>
          <Select
            value={runKind}
            onChange={(value) => { setRunKind(value as RunKind); setPreview(null); }}
            options={RUN_KINDS.map((k) => ({ value: k, label: t(`payroll.runKind.${k}`) }))}
            ariaLabel={t('payroll.runKind.label')}
          />
        </Field>
        {runKind !== 'regular' && askReason && (
          <Field label={t('payroll.runKind.reasonOptional')}>
            <input className="field" value={runKindReason} onChange={(e) => setRunKindReason(e.target.value)} aria-label={t('payroll.runKind.reasonOptional')} />
          </Field>
        )}
      </div>
      {/* The shared FileDrop (K-13): the real file input behind a labelled button, a CSV dropped on the zone. */}
      <FileDrop accept=".csv,text/csv" label={t('payroll.import.cta')} disabled={busy || !canPost} onFiles={(files) => void onFile(files[0])} />
      {!canPost && <p className="hr-hint">{t('payroll.requiresPost')}</p>}
      {postedWarnMonth !== null && (
        <p className="hr-hint" role="status">
          <Status kind="warn" label={t('payroll.import.postedWithWarning', { month: postedWarnMonth })} />
        </p>
      )}
      {preview !== null && (
        <div className="payroll-preview">
          {preview.standingMonth !== null && (
            <p className="hr-hint" role="status">
              <Status kind="warn" label={t('payroll.import.warnStanding', { month: preview.standingMonth })} />
            </p>
          )}
          <label className="payroll-check">
            <input type="checkbox" checked={supplementary} onChange={(e) => setSupplementary(e.target.checked)} />
            <span>{t('payroll.import.supplementary')}</span>
          </label>
          {supplementary && askReason && (
            <Field label={t('payroll.import.supplementaryReason')}>
              <input className="field" value={supplementaryReason} onChange={(e) => setSupplementaryReason(e.target.value)} aria-label={t('payroll.import.supplementaryReason')} />
            </Field>
          )}
          <DataTable
            columns={previewColumns}
            rows={preview.lines.map((l, i) => ({ ...l, rowIndex: i }))}
            rowKey={(l) => String(l.rowIndex)}
            caption={t('payroll.import.title')}
            footer={[
              { key: 'account', content: t('netpay.col.total') },
              { key: 'debit', content: chf(preview.totalDebitMinor) },
              { key: 'credit', content: chf(preview.lines.reduce((s, l) => s + l.creditMinor, 0)) },
            ]}
          />
          {preview.entryDescription !== '' ? <p className="payroll-entry-text" data-testid="payroll-entry-text">{preview.entryDescription}</p> : null}
          {/* The commit of a money write (the wage buchung): the one role of the tinted accent (K-08). */}
          <button
            type="button"
            className="btn btn--accent payroll-action"
            data-money-commit="wage_journal_post"
            disabled={!canPost || busy || !preview.balanced}
            onClick={() => void post()}
            title={canPost ? undefined : t('payroll.requiresPost')}
          >
            {t('payroll.import.post')}
          </button>
        </div>
      )}
      <PayrollColumnMap headers={pending?.headers ?? null} onApply={applyMap} onCancel={cancelMap} />
    </section>
  );
}

export default PayrollPage;
