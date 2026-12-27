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
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { entryHref } from '../../lib/addresses';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, formatMoney } from '../../i18n';
import { formatCalendar, formatMonth } from '../../lib/format';
import { DateField } from '../../components/DateField';
import { DataTable } from '../../components/DataTable';
import { useJustAdded, useTableList, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { EmptyState, ErrorBanner, refusalText } from '../../components/states';
import { FileDrop } from '../../components/FileDrop';
import { SizedBox, SizedBoxes } from '../../components/SizedBoxes';
import { Status, type StatusKind } from '../../components/Status';
import { Modal } from '../../components/Modal';
import { Tabs } from '../../components/Tabs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { VOCABULARY } from '../../components/icons';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { PayrollColumnMap, WageFileHelp, csvTable, decodeWageFile, fileRefusal, type ColumnMapChoice, type WageTable } from './PayrollColumnMap';
import { PayrollReports, yearOf, type Year } from './PayrollReports';
import { PayrollSettlements } from './PayrollSettlements';
import { PayrollProfile } from './PayrollProfile';
import { PayrollNetPay, asRun, useCanPayroll, type Run } from './PayrollNetPay';
import { PayrollClaims, asClaim, isListed, type NetClaim, type ReadClaims } from './PayrollClaims';
import { bookThisMonth, bookThisMonthNumber, bookThisYear } from '../../lib/bookDay';
import { useHeldOpen } from './listParts';

const newKey = () => crypto.randomUUID();
// The confirm's role, passed as a value the way LandedCosts does (the modal-role guard reads literals).
const ALERT_DIALOG = 'alertdialog' as const;
const AddGlyph = VOCABULARY.add.glyph;
const chf = (rappen: number): string => formatMoney(rappen, 'CHF');
const monthKey = (r: MonthRow): string => r.id;
const lineKey = (l: PreviewLine & { rowIndex: number }): string => String(l.rowIndex);
const NO_LINES: (PreviewLine & { rowIndex: number })[] = [];

/** D173 (owner Q12): the run kinds of a wage journal, the engine's `WAGE_RUN_KINDS`. */
const RUN_KINDS = ['regular', 'bonus', 'thirteenth', 'correction'] as const;
type RunKind = (typeof RUN_KINDS)[number];

/** The page's four views: the tabs of layout A, the same four in C under the year's figures. */
export type PayrollView = 'month' | 'settle' | 'people' | 'year';
export const PAYROLL_VIEWS: readonly PayrollView[] = ['month', 'settle', 'people', 'year'];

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
  /** The payment runs could not be read: whether the month is paid is not known. */
  runUnread: boolean;
  /** What people owe back for this month (`list_payroll_net_claims`), or null when it could not be read. */
  claims: NetClaim[] | null;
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

/**
 * The wage month the next file is most likely for: the one after the last standing regular journal, this month when
 * nothing is booked yet, and null once this month is booked (a bonus or a correction: only the person knows its date).
 */
export function nextWageMonth(history: readonly HandoffRow[], thisMonth: string): string | null {
  const booked = history
    .filter((h) => h.type === 'posting' && (h.reversalEntryId ?? null) === null && (h.runKind ?? 'regular') === 'regular')
    .map((h) => h.wageMonth ?? (h.entryDate ?? '').slice(0, 7))
    .filter((m) => m !== '')
    .sort();
  const last = booked[booked.length - 1];
  if (last === undefined) return thisMonth;
  const [y, m] = last.split('-').map(Number) as [number, number];
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return next <= thisMonth ? next : null;
}

/** Q05: read a wage file as text (it feeds the column mapping step). */
function wageFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.onload = () => resolve(decodeWageFile(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(file);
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

/** One part of a month's state: a word of `payroll.page.state`, with its amount. */
interface StatePart { key: string; amountMinor: number }

/**
 * What the month's claims say, never left out beside another state: open, owed by the company, written off beyond the
 * claim, or not read. Empty when no claim says anything that needs a person.
 */
function claimPartsOf(claims: NetClaim[] | null): StatePart[] {
  if (claims === null) return [{ key: 'claimUnread', amountMinor: 0 }];
  const sum = (of: (c: NetClaim) => number) => claims.reduce((n, c) => n + of(c), 0);
  return [
    { key: 'claimOpen', amountMinor: sum((c) => c.openMinor) },
    { key: 'claimOwed', amountMinor: sum((c) => c.owedMinor) },
    { key: 'claimExcess', amountMinor: sum((c) => c.excessMinor) },
    { key: 'claimApart', amountMinor: sum((c) => c.apart?.amountMinor ?? 0) },
  ].filter((p) => p.amountMinor > 0);
}

/**
 * A month's state, glyph AND words (never colour alone): reversed, paid, a claim, or booked with the payment open. What
 * its claims say stands beside each of them, also without a standing run: money came in or was written off before.
 * A claim-only run paid nobody, so its month is never «Bezahlt»; a month that paid others and still holds an open claim
 * is never «Bezahlt» alone.
 */
function stateOf(r: MonthRow): { kind: StatusKind; parts: StatePart[]; done: boolean } {
  const word = (key: string): StatePart => ({ key, amountMinor: 0 });
  const open = claimPartsOf(r.claims);
  if (r.reversed) {
    return { kind: open.length > 0 ? 'warn' : 'inactive', parts: [word('reversed'), ...open], done: false };
  }
  if (r.runUnread) return { kind: 'warn', parts: [word('runUnread'), ...open], done: false };
  if (r.run === null || r.run.status === 'reversed') return { kind: open.length > 0 ? 'warn' : 'pending', parts: [word('booked'), ...open], done: false };
  if (!r.run.claimOnly) return { kind: open.length > 0 ? 'warn' : 'success', parts: [word('paid'), ...open], done: open.length === 0 };
  if (open.length > 0) return { kind: 'warn', parts: open, done: false };
  if (!(r.claims ?? []).some(isListed)) return { kind: 'warn', parts: [word('claim')], done: false };
  return { kind: 'success', parts: [word('claimSettled')], done: true };
}

/** What a run wired; a run whose every wage was kept for an advance or a claim wired nothing and says so. */
function wiredOf(t: ReturnType<typeof useI18n>['t'], run: Run): string {
  return run.nbOfTxs === 0 && !run.claimOnly ? t('netpay.nothingWired') : chf(run.fileTotalMinor);
}

function stateWordsOf(t: ReturnType<typeof useI18n>['t'], r: MonthRow): string {
  return stateOf(r).parts.map((p) => t(`payroll.page.state.${p.key}`, { amount: chf(p.amountMinor) })).join(', ');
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
    const canCancel = useCan('cancel_bookings');
    const canRead = useCan('hr.read');
    const canPayroll = useCanPayroll();
    const [layoutPref] = usePref<string>('payroll.page_layout');
    const layout: PayrollLayout = layoutPref === 'split' ? 'split' : 'rows';

    const [history, setHistory] = useState<HandoffRow[]>([]);
    const [runs, setRuns] = useState<Run[]>([]);
    const [runsFailed, setRunsFailed] = useState(false);
    const [claims, setClaims] = useState<NetClaim[] | null>(null);
    const [claimsFailed, setClaimsFailed] = useState(false);
    const claimsAsked = useRef(0);
    const [years, setYears] = useState<Record<number, Year>>({});
    const [yearsFailed, setYearsFailed] = useState(false);
    const [accounts, setAccounts] = useState<Record<string, Account>>({});
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState<Err | null>(null);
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

    // The claims are read on their own after every try to settle one. A failed read leaves none standing: old figures
    // are never shown as if they were current. Only the newest question's answer counts.
    const askClaims = useCallback(async () => {
      const asked = ++claimsAsked.current;
      const { body } = await client.call('list_payroll_net_claims', { workspaceId });
      const c = isErr(body) ? null : (body as Record<string, unknown>).claims;
      const list = isErr(body) ? null : (Array.isArray(c) ? c : []).map(asClaim);
      const show = () => {
        if (asked !== claimsAsked.current) return;
        setClaims(list);
        setClaimsFailed(list === null);
      };
      return { list, show };
    }, [client, workspaceId]);
    const readClaims: ReadClaims = useCallback(async () => {
      const { list, show } = await askClaims();
      show();
      return list;
    }, [askClaims]);

    // The year's wage cost: after a write-off it is read again on its own, so the open month stays as it is.
    const loadYears = useCallback(async (list: HandoffRow[]) => {
      if (!canRead) return;
      const wanted = new Set<number>([thisYear]);
      for (const h of list) if (h.type === 'posting' && h.entryDate !== undefined) wanted.add(Number((h.wageMonth ?? h.entryDate).slice(0, 4)));
      const answers = await Promise.all(
        [...wanted].filter((y) => Number.isFinite(y)).map((year) =>
          client.call('payroll_year', { workspaceId, year }).then(({ body }) => (isErr(body) ? null : ([year, yearOf(body)] as const))),
        ),
      );
      const next: Record<number, Year> = {};
      for (const a of answers) if (a !== null) next[a[0]] = a[1];
      setYears(next);
      setYearsFailed(answers.some((a) => a === null));
    }, [client, workspaceId, canRead, thisYear]);

    const load = useCallback(async () => {
      if (workspaceId === null) { setLoading(false); return; }
      setLoading(true);
      setFailed(null);
      const res = await client.call('list_payroll_handoffs', { workspaceId });
      if (isErr(res.body)) { setFailed(res.body); setLoading(false); return; }
      const list = handoffRows(res.body);
      setHistory(list);
      setLoading(false);
      // The year figures and the paid runs ride beside the list, never in front of it: a refused or failed
      // read costs its column and nothing else.
      if (canPayroll) {
        // Together: a month never reads «Bezahlt» while its claims are still on the way.
        void Promise.all([client.call('list_payroll_net_pay_runs', { workspaceId }), askClaims()]).then(([{ body }, asked]) => {
          asked.show();
          // Runs that were read before and cannot be read now are old: the page says so instead of «Zahlung offen».
          setRunsFailed(isErr(body));
          if (isErr(body)) return;
          const r = (body as Record<string, unknown>).runs;
          setRuns((Array.isArray(r) ? r : []).map(asRun));
        });
      }
      void loadYears(list);
    }, [client, workspaceId, canPayroll, askClaims, loadYears]);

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
      // A month's claims stand with ONE of its postings: the regular one, or, while none stands, the last reversed one.
      const claimRow = new Map<string, HandoffRow>();
      for (const h of history) {
        if (h.type !== 'posting' || (h.runKind ?? 'regular') !== 'regular') continue;
        const month = h.wageMonth ?? (h.entryDate ?? '').slice(0, 7);
        const seen = claimRow.get(month);
        const stands = (x: HandoffRow) => (x.reversalEntryId ?? null) === null;
        if (seen === undefined || (stands(h) && !stands(seen)) || (stands(h) === stands(seen) && h.createdAt > seen.createdAt)) claimRow.set(month, h);
      }
      return history
        .filter((h) => h.type === 'posting')
        .map((h) => {
          const wageMonth = h.wageMonth ?? (h.entryDate ?? '').slice(0, 7);
          const reversed = (h.reversalEntryId ?? null) !== null;
          const runKind = h.runKind ?? 'regular';
          // A run pays the month's regular journal; a reversed journal shows no payment of its own. A run that paid
          // somebody speaks for the month before a claim-only one does.
          const standing = runKind === 'regular' && !reversed ? runs.filter((r) => r.runMonth === wageMonth && r.status !== 'reversed') : [];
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
            run: runsFailed ? null : (standing.find((r) => !r.claimOnly) ?? standing[0] ?? null),
            runUnread: runsFailed && runKind === 'regular',
            claims: claimRow.get(wageMonth)?.id !== h.id ? [] : claims?.filter((c) => c.claimMonth === wageMonth) ?? (claimsFailed ? null : []),
            exportBefore: exports.find((e) => e.createdAt <= h.createdAt) ?? null,
          };
        })
        .sort(byMonth);
    }, [history, runs, runsFailed, claims, claimsFailed, wageCost]);

    // Claims are settled and runs paid inside the opened month: the heads keep it where it was (`useHeldOpen`).
    const as = useHeldOpen(rows, open, monthKey);
    const columns = useMemo<TableColumn<MonthRow>[]>(
      () => [
        { key: 'month', header: t('payroll.page.col.month'), name: true, value: (r) => formatMonth(r.wageMonth, locale), order: (r) => Number(r.wageMonth.replace('-', '')) },
        { key: 'kind', header: t('payroll.page.col.kind'), kind: 'category', value: (r) => t(`payroll.runKind.${r.runKind}`), render: (r) => <span className="payroll-dim">{t(`payroll.runKind.${r.runKind}`)}</span> },
        { key: 'state', header: t('payroll.page.col.state'), kind: 'status', value: (r) => stateWordsOf(t, as(r)), render: (r) => <Status kind={stateOf(r).kind} label={stateWordsOf(t, r)} /> },
        // The booked cost and what was paid out: never hidden.
        { key: 'cost', header: t('payroll.page.col.cost'), kind: 'amount', always: true, ...(yearsFailed ? { readAgain: () => void loadYears(history) } : {}), value: (r) => {
          const cost = as(r).wageCostRappen;
          return cost === null ? null : { minor: cost, currency: 'CHF' };
        }, render: (r) => (r.wageCostRappen === null ? null : <SignedAmount minor={r.wageCostRappen} currency="CHF" plus={false} spaced />) },
        ...(canPayroll
          ? [
              {
                key: 'paid',
                header: t('payroll.page.col.paid'),
                kind: 'amount' as const,
                always: true,
                ...(runsFailed ? { readAgain: () => void load() } : {}),
                value: (r: MonthRow) => {
                  const { run } = as(r);
                  return run === null || (run.nbOfTxs === 0 && !run.claimOnly) ? null : { minor: run.fileTotalMinor, currency: 'CHF' };
                },
                render: (r: MonthRow) =>
                  r.run === null ? (
                    <span className="payroll-dim">–</span>
                  ) : r.run.nbOfTxs === 0 && !r.run.claimOnly ? (
                    t('netpay.nothingWired')
                  ) : (
                    <SignedAmount minor={r.run.fileTotalMinor} currency="CHF" plus={false} spaced />
                  ),
              },
            ]
          : []),
      ],
      [t, locale, canPayroll, as, yearsFailed, runsFailed, loadYears, load, history],
    );
    const list = useTableList<MonthRow>({
      id: 'hr-wage-months',
      // Filters on wage amounts are one company's own.
      headId: `hr-wage-months.${workspaceId ?? ''}`,
      name: t('payroll.page.tab.month'),
      columns,
      rows,
      rowKey: monthKey,
      loads: 'all',
      defaultSort: { key: 'month', dir: 'desc' },
      // Layout C shows the months as a strip, not as this list.
      configurable: layout === 'rows' && view === 'month',
    });
    // The month just booked is seen, whatever the heads filter: else it is booked a second time.
    const added = useJustAdded(list);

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
      month: (m: string) => formatMonth(m, locale),
    };

    const detail = (r: MonthRow) => (
      <MonthDetail
        row={r}
        accounts={accounts}
        canCancel={canPost && canCancel}
        onReverse={() => { setReverseReason(''); setReversing(r); }}
        onPaid={() => void load()}
        onReadClaims={readClaims}
        onClaimSettled={() => void loadYears(history)}
      />
    );

    const openImport = (month?: string) => { setImportMonth(month ?? null); setImportOpen(true); };

    const monthsEmpty = (
      <EmptyState
        title={t('payroll.page.empty.title')}
        hint={t('payroll.page.empty.hint')}
        action={canPost ? { label: t('payroll.import.cta'), onClick: () => openImport() } : undefined}
      />
    );

    const monthList = failed !== null ? (
      <ErrorBanner context="read" error={failed} message={t('payroll.err.load')} onRetry={() => void load()} />
    ) : (
      <DataTable
        list={list}
        loading={loading}
        caption={t('payroll.page.tab.month')}
        skeletonRows={3}
        emptyState={monthsEmpty}
        expand={{ render: detail, label: (r) => t('payroll.page.rowLabel', { month: words.month(r.wageMonth) }), name: (r) => words.month(r.wageMonth), openKey: open, onOpenChange: setOpen }}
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
            onReadAgain={() => void load()}
          />
        )}

        {importOpen && (
          <WageImport
            month={importMonth}
            proposed={loading || failed ? null : nextWageMonth(history, bookThisMonth())}
            onClose={() => setImportOpen(false)}
            onPosted={(id) => { added(id); void load(); }}
          />
        )}

        <Tabs
          label={t('hr.tab.lohn')}
          activeId={view}
          onChange={(id) => onView(PAYROLL_VIEWS.includes(id as PayrollView) ? (id as PayrollView) : 'month')}
          tabs={PAYROLL_VIEWS.map((id) => ({ id, label: id === 'month' && !loading && failed === null ? `${t('payroll.page.tab.month')} ${rows.length}` : t(`payroll.page.tab.${id}`) }))}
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

/** One section of an open month: its number and title, a check once the step is done, else what is open (`open`). */
function Step({ title, done, open, children }: { title: string; done: boolean; open?: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section className="payroll-step" data-done={done ? '' : undefined}>
      <h3 className="payroll-step-head">
        <Status kind={done ? 'success' : 'pending'} label={title} />
        <span className="visually-hidden">{done ? t('payroll.page.step.done') : (open ?? t('payroll.page.step.open'))}</span>
      </h3>
      {children}
    </section>
  );
}

interface EntryLine { account: string; debit: number; credit: number }

/** An open wage month: Übergabe, Lohndatei, Buchung, Nettolöhne, one below the other. */
function MonthDetail({ row, accounts, canCancel, onReverse, onPaid, onReadClaims, onClaimSettled }: {
  row: MonthRow;
  accounts: Record<string, Account>;
  canCancel: boolean;
  onReverse: () => void;
  onPaid: () => void;
  onReadClaims: ReadClaims;
  onClaimSettled: () => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const canReadBooks = useCan('read_books');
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
  const reversedClaims = row.claims?.filter(isListed) ?? null;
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
          {canReadBooks && row.postedEntryId !== '' && <Link className="link-inline" to={entryHref(row.postedEntryId)}>{t('payroll.page.book.open')}</Link>}
          {row.reversed ? (
            <Status kind="inactive" label={t('payroll.history.reversed')} />
          ) : canCancel ? (
            <button type="button" className="btn btn--ghost btn--sm payroll-reverse" onClick={onReverse}>
              {t('payroll.reverse.action')}
            </button>
          ) : null}
        </div>
      </Step>
      {row.runKind === 'regular' && !row.reversed && (
        <Step title={t('payroll.page.step.net')} done={stateOf(row).done} open={stateOf(row).kind === 'pending' ? undefined : stateWordsOf(t, row)}>
          {row.runUnread ? (
            // Whether the month is paid is not known: it is read again before anything is paid.
            <ErrorBanner context="read" message={t('payroll.page.state.runUnread')} onRetry={onPaid} />
          ) : (
          <PayrollNetPay runMonth={row.wageMonth} run={row.run} claims={row.claims} claimsFailed={row.claims === null} onReadClaims={onReadClaims} onClaimSettled={onClaimSettled} onPaid={onPaid} />
          )}
        </Step>
      )}
      {/* A reversed journal pays nobody, but what its month's run left open is still owed and settled here. */}
      {row.reversed && (reversedClaims === null || reversedClaims.length > 0) && (
        <Step title={t('payroll.page.step.net')} done={false} open={stateWordsOf(t, row)}>
          <PayrollClaims claims={reversedClaims} failed={reversedClaims === null} onRead={onReadClaims} onSettled={onClaimSettled} />
        </Step>
      )}
    </div>
  );
}

/** One figure of the year, in a box of its own that its corner sizes. */
function YearFigure({ id, name, num = false, children }: { id: string; name: string; num?: boolean; children: ReactNode }) {
  return (
    <SizedBox id={id} name={name} className="payroll-kpi">
      {(corner) => (
        <>
          <span className="payroll-kpi-k">{name}</span>
          <span className={num ? 'payroll-kpi-v t-num' : 'payroll-kpi-v'}>{children}</span>
          {corner}
        </>
      )}
    </SizedBox>
  );
}

/** Layout C: the year's four figures above the months. */
function YearFigures({ year, years, onYear, data, rows, canPayroll, onReadAgain }: {
  year: number;
  years: number[];
  onYear: (year: number) => void;
  data: Year | null;
  rows: MonthRow[];
  canPayroll: boolean;
  onReadAgain: () => void;
}) {
  const { t } = useI18n();
  const inYear = rows.filter((r) => r.wageMonth.startsWith(`${year}-`));
  const cost = data === null ? null : data.months.reduce((s, m) => s + m.wageCostRappen, 0);
  const paid = inYear.reduce((s, r) => s + (r.run === null ? 0 : r.run.fileTotalMinor), 0);
  // A sum over runs that could not be read would be a false 0.00.
  const paidUnread = inYear.some((r) => r.runUnread);
  const thisYear = bookThisYear();
  const last = year < thisYear ? 12 : year === thisYear ? bookThisMonthNumber() : 0;
  let notBooked = 0;
  for (let m = 1; m <= last; m++) {
    const key = `${year}-${String(m).padStart(2, '0')}`;
    if (!inYear.some((r) => r.wageMonth === key && r.runKind === 'regular' && !r.reversed)) notBooked += 1;
  }
  const recon = data?.recon;
  const boxes = ['cost', ...(canPayroll ? ['paid'] : []), 'recon', 'open'].map((id) => ({ id, own: 1 as const }));
  return (
    <div className="payroll-kpis-wrap">
      <SizedBoxes page="payroll" boxes={boxes} min={160} quarter={200} cap={boxes.length} className="payroll-kpis" role="group" aria-label={t('payroll.page.kpi.label', { year: String(year) })}>
        <YearFigure id="cost" name={t('payroll.page.kpi.cost', { year: String(year) })} num>{cost === null ? '' : chf(cost)}</YearFigure>
        {canPayroll && <YearFigure id="paid" name={t('payroll.page.kpi.paid')} num={!paidUnread}>{paidUnread ? <button type="button" className="btn btn--ghost btn--sm" onClick={onReadAgain}>{t('dataTable.readAgain')}</button> : chf(paid)}</YearFigure>}
        <YearFigure id="recon" name={t('payroll.reports.recon')}>
          {recon === undefined ? '' : recon.differenceRappen === null ? (
            <Status kind="pending" label={t('payroll.reports.notDeclared')} />
          ) : recon.differenceRappen === 0 ? (
            <Status kind="success" label={t('payroll.reports.match')} />
          ) : (
            <Status kind="warn" label={t('payroll.reports.diff', { amount: chf(recon.differenceRappen) })} />
          )}
        </YearFigure>
        <YearFigure id="open" name={t('payroll.page.kpi.open')} num>{notBooked}</YearFigure>
      </SizedBoxes>
      {years.length > 1 && <Select value={String(year)} onChange={(v) => onYear(Number(v))} options={years.map((y) => ({ value: String(y), label: String(y) }))} ariaLabel={t('payroll.reports.year')} />}
    </div>
  );
}

/** Layout C: the twelve months on the left (their state and what was paid), the chosen month on the right. */
function MonthSplit({ rows, year, loading, failed, onRetry, detail, canPost, onImport }: {
  rows: MonthRow[];
  year: number;
  loading: boolean;
  failed: Err | null;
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

  if (failed !== null) return <ErrorBanner context="read" error={failed} message={t('payroll.err.load')} onRetry={onRetry} />;

  const label = (s: (typeof slots)[number]) => {
    const name = formatMonth(s.month, locale);
    return s.row !== null && s.row.runKind !== 'regular' ? `${name}, ${t(`payroll.runKind.${s.row.runKind}`)}` : name;
  };
  const stateWords = (s: (typeof slots)[number]) => (s.row === null ? t('payroll.page.state.none') : stateWordsOf(t, s.row));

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
              <span className="payroll-strip-n t-num">{s.row === null ? '' : s.row.run !== null ? (s.row.run.claimOnly ? stateWordsOf(t, s.row) : wiredOf(t, s.row.run)) : s.row.wageCostRappen === null ? '' : chf(s.row.wageCostRappen)}</span>
            </button>
          </div>
        ))}
      </div>
      <div className="payroll-split-month">
        <div className="payroll-split-head">
          <h2>{label(current)}</h2>
          {current.row !== null && <Status kind={stateOf(current.row).kind} label={stateWordsOf(t, current.row)} />}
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
function WageImport({ month, proposed, onClose, onPosted }: { month: string | null; proposed: string | null; onClose: () => void; onPosted: (wageJournalPostId: string) => void }) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canPost = useCan('post');
  const askReason = useAskReason();

  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [read, setPreview] = useState<Preview | null>(null);
  const [entryDate, setEntryDate] = useState(month === null ? '' : `${month}-25`);
  // A preview counts only for the date in the field, whoever changed that date and whenever the answer arrived: never
  // book another one than the field shows.
  const preview = read !== null && read.entryDate === entryDate ? read : null;
  // D173 (owner Q8): a supplementary posting skips the month guard for this one call (audited; D204: no reason).
  const [supplementary, setSupplementary] = useState(false);
  // D173 (owner Q12): the run kind, default regular; only a regular run meets the month guard.
  const [runKind, setRunKind] = useState<RunKind>('regular');
  const [runKindReason, setRunKindReason] = useState('');
  const [supplementaryReason, setSupplementaryReason] = useState('');
  const [postedWarnMonth, setPostedWarnMonth] = useState<string | null>(null);
  const [dateMissing, setDateMissing] = useState(false);
  // The person's own date stands: a proposal arriving later never replaces it.
  const dateTouched = useRef(false);
  // Q05: the uploaded file, and whether its columns are being asked for (PayrollColumnMap). It stays until it is booked
  // or replaced, so a missing date or a refusal never costs the upload or the column choice.
  const [source, setSource] = useState<{ file: File; table: WageTable } | null>(null);
  const [asking, setAsking] = useState(false);
  const stored = useRef<{ file: File; fileRef: string } | null>(null);

  useEffect(() => { if (month !== null) { setEntryDate(`${month}-25`); setDateMissing(false); setPreview(null); } }, [month]);
  useEffect(() => { if (month === null && proposed !== null && source === null && !dateTouched.current) setEntryDate(`${proposed}-25`); }, [month, proposed, source]);

  const changeDate = useCallback((value: string) => {
    if (value === entryDate) return;
    dateTouched.current = true;
    setEntryDate(value);
    setDateMissing(false);
    setPreview(null);
  }, [entryDate]);

  /** Ask for the columns, or first for the date the entry is to carry: an empty one is never read as today. */
  const start = useCallback(() => {
    setError(null);
    setPreview(null);
    if (entryDate === '') { setDateMissing(true); return; }
    setAsking(true);
  }, [entryDate]);

  const onFile = useCallback(async (file: File | undefined) => {
    if (workspaceId === null || file === undefined) return;
    setPostedWarnMonth(null);
    setSource({ file, table: csvTable(await wageFileText(file)) });
    start();
  }, [workspaceId, start]);

  const runPreview = useCallback(async (file: File, choice: ColumnMapChoice): Promise<Err | null> => {
    if (workspaceId === null) return null;
    setBusy(true);
    if (stored.current?.file !== file) {
      // Q01 lo-use-file-gate: the wage file is stored under its gated record (hr.manage), never as a plain file.
      const up = await client.call('wage_file_upload', { workspaceId, contentBase64: await fileToBase64(file), filename: file.name, idempotencyKey: newKey() });
      if (isErr(up.body)) { setBusy(false); return up.body; }
      stored.current = { file, fileRef: String((up.body as Record<string, unknown>).fileRef) };
    }
    const { fileRef } = stored.current;
    const pv = await client.call('wage_journal_post', {
      workspaceId, fileRef, entryDate, runKind,
      ...(runKind !== 'regular' && runKindReason.trim() !== '' ? { runKindReason } : {}),
      ...choice,
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(pv.body)) return pv.body;
    const body = pv.body as Record<string, unknown>;
    const p = body.preview as Record<string, unknown> | undefined;
    if (p === undefined) return null;
    setPreview({
      fileRef,
      entryDate,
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
    return null;
  }, [client, workspaceId, entryDate, runKind, runKindReason]);

  const applyMap = useCallback(async (choice: ColumnMapChoice): Promise<Err | null> => {
    if (source === null) return null;
    const refused = await runPreview(source.file, choice);
    // A choice made in the step is refused in the step; a file that went straight on is refused on the card.
    if (refused !== null && choice.columnMap !== undefined) return refused;
    setError(refused);
    setAsking(false);
    return null;
  }, [source, runPreview]);
  // The refusal the step was closed with stands on the card, beside the file it is about.
  const cancelMap = useCallback((refused: Err | null) => { setAsking(false); setError(refused); }, []);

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
    setSource(null);
    dateTouched.current = false;
    setSupplementary(false);
    setSupplementaryReason('');
    setRunKind('regular');
    setRunKindReason('');
    onPosted(String((res.body as Record<string, unknown>).wageJournalPostId ?? ''));
    if (warned === null) onClose();
  }, [client, workspaceId, preview, supplementary, supplementaryReason, runKind, runKindReason, onPosted, onClose]);

  // The one balanced entry the file makes: booked whole, so no line is ever filtered away and no column hidden.
  const previewColumns = useMemo<TableColumn<PreviewLine & { rowIndex: number }>[]>(
    () => [
      { key: 'account', header: t('payroll.preview.account'), name: true, value: (l) => l.accountNumber },
      { key: 'debit', header: t('payroll.preview.debit'), kind: 'amount', always: true, value: (l) => (l.debitMinor > 0 ? { minor: l.debitMinor, currency: 'CHF' } : null) },
      { key: 'credit', header: t('payroll.preview.credit'), kind: 'amount', always: true, value: (l) => (l.creditMinor > 0 ? { minor: l.creditMinor, currency: 'CHF' } : null) },
    ],
    [t],
  );
  const previewRows = useMemo(() => preview?.lines.map((l, i) => ({ ...l, rowIndex: i })) ?? NO_LINES, [preview]);
  const previewList = useTableList<PreviewLine & { rowIndex: number }>({
    id: 'hr-wage-preview',
    columns: previewColumns,
    rows: previewRows,
    rowKey: lineKey,
    loads: 'all',
    filterable: false,
    remember: false,
    configurable: false,
  });

  return (
    <section className="payroll-card payroll-import" aria-labelledby="payroll-import-h">
      <div className="payroll-card-head">
        <h2 id="payroll-import-h">{t('payroll.page.import')}</h2>
        <WageFileHelp />
        <span className="payroll-spacer" />
        <IconButton icon="close" small context={t('payroll.page.import')} onClick={onClose} />
      </div>
      {error !== null && <ErrorBanner error={error} message={fileRefusal(t, error)} />}
      <div className="payroll-step-row payroll-step-row--top">
        <Field label={t('payroll.import.date')} error={dateMissing ? <Status kind="danger" label={t('payroll.import.dateMissing')} /> : undefined}>
          <DateField draft value={entryDate || null} disabled={busy} onChange={(iso) => changeDate(iso ?? '')} ariaLabel={t('payroll.import.date')} />
        </Field>
        <Field label={t('payroll.runKind.label')}>
          <Select
            value={runKind}
            disabled={busy}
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
      {source !== null && !asking && (
        <div className="payroll-step-row payroll-step-row--file">
          <span>{source.file.name}</span>
          <button type="button" className="btn btn--secondary" disabled={busy || !canPost} onClick={start}>{t('payroll.map.apply')}</button>
        </div>
      )}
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
            list={previewList}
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
      <PayrollColumnMap table={asking && source !== null ? source.table : null} onApply={applyMap} onCancel={cancelMap} />
    </section>
  );
}

export default PayrollPage;
