/**
 * A07, MWST-Abrechnung (`/mwst`): the VAT return for one filing period.
 *
 * THE CEILING ON THIS WHOLE CAPABILITY, stated first because everything below is shaped by it.
 * There is no ESTV submission API and there never has been. eCH-0217 v2.0.0 is a file FORMAT for
 * upload, not a transport, and the ESTV instructs the filer to export from their accounting software
 * and upload the file themselves. So the journey leaves the product at step 4 of 5 and comes back,
 * and no control anywhere on this surface, in any state or either language, says "An ESTV senden".
 *
 * THE PRIMARY ACTION IS THE EXPORT, AND THE SLOT THAT WAS HELD OPEN FOR IT IS NOW FILLED. Owner
 * decision W3 settles the emphasis: the export takes `.btn--primary` and "Als eingereicht markieren"
 * stays `.btn--secondary` behind a confirm, matching the law `Periods.tsx` already set (the
 * reversible `closeMonth` is primary, the irreversible `closeYear` is secondary plus a confirm).
 *
 * This surface shipped deliberately WITHOUT that button, and said so on step 3 of the journey,
 * because `vat_export_ech0217` did not exist: a disabled button in the accent slot advertises a
 * capability by shape while withholding it, and the operator cannot tell "not yet built" from "not
 * allowed here". The verb landed (eCH-0217 v2.0.0, validated against the vendored XSD), so the
 * apology on step 3 became false copy the same hour and is replaced by what the button does. The
 * surface's own suite asserted the verb's ABSENCE so it would fail on exactly this day; that test is
 * now an assertion of the new truth rather than a deletion.
 *
 * FIVE REFUSALS, ONE OF WHICH THE DESIGN NEVER NAMED. `computeVatReturn` refuses an IST workspace
 * outright (`unsupported` / `ist_timing_not_implemented`) rather than handing an Ist filer the Soll
 * figures, which would be a wrong return that looks right. Every refusal replaces the table, because
 * the engine returns the refusal INSTEAD of a payload: there are no figures to leave on screen.
 *
 * AND THEY ARRIVE ON EITHER OF TWO READS, which is the correction that made `needsConfig` visible.
 * `listVatPeriods` shares the `needs_vat_config` gate with `computeVatReturn` and is called first,
 * so on an unconfigured workspace the return read never happens: the surface has to be able to name
 * a refusal that came back on the PERIOD list, or the state a new operator lands in has no words.
 * Measured against the built engine on 2026-07-29: a workspace that never configured MWST answers
 * `needs_vat_config` on `vat_periods` and on `vat_return` alike, and a workspace put into `saldo`
 * with no Saldosteuersatz (which `set_vat_method` permits and `vat_configure` refuses) answers
 * `vat_periods` with 2026-H1/H2 and then refuses the return with the same code.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader, backState } from '../../components/SurfaceHeader';
import { OverflowMenu } from '../../components/OverflowMenu';
import { IconButton } from '../../components/IconButton';
import { EmptyState, ErrorBanner, NoWorkspaceState, Skeleton } from '../../components/states';
import { useCan, CAP } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { EntryDrawer } from '../Journal/EntryDrawer';
import { Abstimmung } from './Abstimmung';
import { DifferenceRows } from './DifferenceRows';
import { FormLineTable, type DrillActions, type DrillEntry, type DrillState } from './FormLineTable';
import { ProblemChips, type ChipFacts, type ChipId } from './ProblemChips';
import { DueDate } from './DueDate';
import { PeriodList } from './PeriodList';
import { ReceiptPanel, type ReceiptOpen } from './ReceiptPanel';
import { JourneyLine } from './JourneyLine';
import { useChecklistRun } from './useChecklistRun';
import { MarkFiledDialog } from './MarkFiledDialog';
import { PeriodPicker } from './PeriodPicker';
import { RefusalPanel } from './Refusal';
import { Settlement, type SettlementState } from './Settlement';
import { useVatExport, VatExportButton, VatExportOutcome } from './VatExport';
import { LockGlyph } from './glyphs';
import {
  bridgeOf,
  parseVatPeriodChecks,
  parseVatPeriods,
  parseVatReturn,
  periodTitle,
  refusalOf,
  renderForm,
  statusOf,
  todayIso,
  type Refusal,
  type VatPeriod,
  type VatPeriodChecksView,
  type VatReturnView,
} from './model';
import './VatReturn.css';

/** One drill page (r-all-rows): `vat_period_checks` pages the Ziffer's bookings, «Mehr» loads the next. */
const DRILL_PAGE = 50;

/** The six person settings of the screen (src/core/customization/prefDefs/vat.ts). */
/** The gear's six rows in the page's order (D272): Perioden, Ziffern, Formular, Bezeichnung, Schritte, Beleg. */
const VIEW_KEYS = ['vat.return_layout', 'vat.return_form_rows', 'vat.return_form_look', 'vat.return_form_labels', 'vat.return_steps', 'vat.return_receipt_open'];

/**
 * ONE WORKSPACE, ONE MOUNT (critic F1 of the D152 pass). Every piece of state below belongs to the
 * workspace it was read or done in: the selected period, the return, the export outcome, the G22 run,
 * the open disclosures and dialogs, the settlement panel. A workspace switch therefore remounts the
 * whole surface rather than resetting fields one by one, so no field can be forgotten: before this, a
 * Q2 export in one workspace put another workspace that never exported on step 4 with the filing
 * button in its header, and the export's refusal and cross-check followed the switch as well.
 */
export function VatReturn() {
  const workspaceId = useWorkspaceId();
  return <VatReturnSurface key={workspaceId ?? ''} />;
}

function VatReturnSurface() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  /**
   * THE PADLOCK (A24, F5 retrofit). The ONE write here, `vat_mark_filed`, is the statutory
   * statement gated on `vat_file` (owner and Treuhänder by default), so its affordance is absent
   * without it. Computing and exporting the return stay: they are reads.
   */
  const canFile = useCan(CAP.vatFile);

  const [periods, setPeriods] = useState<VatPeriod[]>([]);
  const [periodsLoading, setPeriodsLoading] = useState(true);
  const [periodsFailed, setPeriodsFailed] = useState(false);
  /**
   * THE PERIOD LIST CAN BE REFUSED FOR A REASON THE SURFACE CAN NAME, and it used to throw that
   * reason away.
   *
   * `listVatPeriods` refuses an unconfigured workspace with the SAME `needs_vat_config` code
   * `computeVatReturn` uses, and it refuses FIRST: with no period selected, `loadReturn` returns at
   * its `period === null` guard and never calls `vat_return` at all. So flattening this read's
   * rejection into `periodsFailed` left the commonest first-run state on the surface with a title, a
   * journey strip and no explanation, while the one sentence that existed sat inside a menu the
   * operator had to open. Carrying the code through is what lets `RefusalPanel` say it out loud and
   * hand over the route to /vat.
   */
  const [periodsRefusal, setPeriodsRefusal] = useState<Refusal | null>(null);
  // `?period=` (the way back from the Bank drill-down, D272) names the period to open; otherwise the newest ended.
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string | null>(() => searchParams.get('period'));

  const [view, setView] = useState<VatReturnView | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [currency, setCurrency] = useState('CHF');

  const [expanded, setExpanded] = useState<string | null>(null);
  const [drill, setDrill] = useState<DrillState | null>(null);
  const [openEntryId, setOpenEntryId] = useState<string | null>(null);
  // The MWST-Abrechnung screen of 12.12.2026: the receipt column, the filter, the checks, the amounts.
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  /** A booking opened from outside the drill (a Differenz row): the panel shows it while it stays selected. */
  const [pinnedEntry, setPinnedEntry] = useState<DrillEntry | null>(null);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [receiptNonce, setReceiptNonce] = useState(0);
  const [checks, setChecks] = useState<VatPeriodChecksView | null>(null);
  const [amounts, setAmounts] = useState<ReadonlyMap<string, number>>(new Map());
  const [layoutPref] = usePref<string>('vat.return_layout');
  const [formRowsPref] = usePref<string>('vat.return_form_rows');
  const [stepsPref] = usePref<string>('vat.return_steps');
  const [receiptPref] = usePref<string>('vat.return_receipt_open');
  const [formLookPref] = usePref<string>('vat.return_form_look');
  const [formLabelsPref] = usePref<string>('vat.return_form_labels');
  // D272: the chip whose docked panel is open (Differenz, feed deviations, rounding); the receipt has its own state.
  const [side, setSide] = useState<'diff' | 'round' | null>(null);
  const periodsLeft = (layoutPref ?? 'periods_left') === 'periods_left';
  const receiptMode: ReceiptOpen = receiptPref === 'overlay' || receiptPref === 'inline' ? receiptPref : 'panel';

  const [confirming, setConfirming] = useState(false);
  const [filingPending, setFilingPending] = useState(false);
  const [filingFailed, setFilingFailed] = useState(false);
  // A38 (D129 leg 2): the settlement panel's posted state, lifted so the strip's sixth step and the
  // panel read one fact. Null until the panel has answered (or when its read refused).
  const [settlementState, setSettlementState] = useState<SettlementState | null>(null);
  const canPost = useCan(CAP.post);

  const year = (selected ?? todayIso()).slice(0, 4);

  // --- the period list -------------------------------------------------------------------------
  /**
   * Request tokens: only the LATEST read of each kind may write its answer. A slow answer for the
   * period (or year) the operator has already left would otherwise land on the one now on screen,
   * and on this surface that means one period's figures under another period's name.
   */
  const periodsToken = useRef(0);
  const returnToken = useRef(0);
  const drillToken = useRef(0);

  const loadPeriods = useCallback(async () => {
    const token = (periodsToken.current += 1);
    if (workspaceId === null) {
      setPeriodsLoading(false);
      return;
    }
    setPeriodsLoading(true);
    setPeriodsFailed(false);
    setPeriodsRefusal(null);
    const { body, status } = await client.call('vat_periods', { workspaceId, year });
    if (token !== periodsToken.current) return;
    if (isErr(body)) {
      // BOTH, and they are not redundant. `periodsFailed` stays true so the picker keeps its own
      // scoped error row: without it the menu would fall through to "no periods defined", which is
      // a different and untrue statement. The refusal is the surface-level answer, and it is the one
      // that carries the way out.
      setPeriodsFailed(true);
      setPeriodsRefusal(refusalOf(body, status));
      setPeriodsLoading(false);
      return;
    }
    const parsed = parseVatPeriods(body);
    if (parsed === null) {
      setPeriodsFailed(true);
      setPeriodsLoading(false);
      return;
    }
    setPeriods(parsed.periods);
    // A `?period=` that this year does not have falls back to the newest ended period.
    setSelected((current) => (current !== null && !parsed.periods.some((p) => p.label === current) ? null : current));
    // Land on the most recent period that has ENDED, which is the one a filer opens this screen to
    // file. Falling back to the first is what a workspace mid-January gets, and it is right there
    // too: nothing has ended yet.
    setSelected((current) => {
      if (current !== null) return current;
      const today = todayIso();
      const ended = parsed.periods.filter((p) => p.periodEnd < today);
      const pick = ended.length > 0 ? ended[ended.length - 1] : parsed.periods[0];
      return pick?.label ?? null;
    });
    setPeriodsLoading(false);
  }, [client, workspaceId, year]);

  useEffect(() => {
    void loadPeriods();
  }, [loadPeriods]);

  // The base currency is a workspace fact, read rather than assumed: a hardcoded CHF would print
  // the wrong unit on the one screen whose figures go to a tax authority.
  useEffect(() => {
    if (workspaceId === null) return;
    void client.call('get_company_profile', { workspaceId }).then(({ body }) => {
      if (isErr(body)) return;
      const base = (body as { baseCurrency?: unknown }).baseCurrency;
      if (typeof base === 'string' && base.length > 0) setCurrency(base);
    });
  }, [client, workspaceId]);

  // --- the return ------------------------------------------------------------------------------
  const period = useMemo(() => periods.find((p) => p.label === selected) ?? null, [periods, selected]);

  const loadReturn = useCallback(async () => {
    const token = (returnToken.current += 1);
    if (workspaceId === null || period === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setRefusal(null);
    const { body, status } = await client.call('vat_return', {
      workspaceId,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
    });
    if (token !== returnToken.current) return;
    if (isErr(body)) {
      const known = refusalOf(body, status);
      if (known === null) setFailed(true);
      setRefusal(known);
      setView(null);
      setLoading(false);
      return;
    }
    const parsed = parseVatReturn(body);
    if (parsed === null) setFailed(true);
    setView(parsed);
    setLoading(false);
  }, [client, workspaceId, period]);

  useEffect(() => {
    void loadReturn();
  }, [loadReturn]);

  // --- the checks (r-check-belege, r-check-bank) ---------------------------------------------------
  const checksToken = useRef(0);
  const loadChecks = useCallback(async () => {
    const token = (checksToken.current += 1);
    if (workspaceId === null || period === null) return;
    const { body } = await client.call('vat_period_checks', { workspaceId, periodStart: period.periodStart, periodEnd: period.periodEnd });
    if (token !== checksToken.current) return;
    setChecks(isErr(body) ? null : parseVatPeriodChecks(body));
  }, [client, workspaceId, period]);

  useEffect(() => {
    setChecks(null);
    void loadChecks();
  }, [loadChecks]);

  // --- r-list-amount: the amount per period in the list, one `vat_return` read per ended period ------------
  // The selected period is NOT read again here: its amount is the open return's own (the effect below), so a
  // period is read once. `selectedRef` keeps the selection out of this effect's deps: switching periods must not
  // re-read the whole list.
  // Another workspace's amounts never show under this one.
  useEffect(() => {
    setAmounts(new Map());
  }, [workspaceId]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => {
    if (workspaceId === null || !periodsLeft) return undefined;
    let live = true;
    const today = todayIso();
    void Promise.all(
      periods
        .filter((p) => p.periodEnd < today && p.label !== selectedRef.current)
        .map(async (p) => {
          const { body } = await client.call('vat_return', { workspaceId, periodStart: p.periodStart, periodEnd: p.periodEnd });
          const parsed = isErr(body) ? null : parseVatReturn(body);
          return parsed === null ? null : ([p.label, parsed.payableMinor - parsed.creditMinor] as const);
        }),
    ).then((pairs) => {
      if (!live) return;
      setAmounts((prev) => {
        const next = new Map(prev);
        for (const pair of pairs) if (pair !== null) next.set(pair[0], pair[1]);
        return next;
      });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, periods, periodsLeft]);

  // The open return's amount is the list's amount for its period (an ended one), without a second read.
  useEffect(() => {
    if (view === null || period === null || view.periodStart !== period.periodStart || period.periodEnd >= todayIso()) return;
    const amount = view.payableMinor - view.creditMinor;
    setAmounts((prev) => {
      if (prev.get(period.label) === amount) return prev;
      const next = new Map(prev);
      next.set(period.label, amount);
      return next;
    });
  }, [period, view]);

  // --- S3, the drill-down, paged (r-all-rows) ----------------------------------------------------
  const readDrill = useCallback(
    async (code: string, offset: number, missingOnly: boolean) => {
      if (workspaceId === null || period === null) return null;
      const { body } = await client.call('vat_period_checks', {
        workspaceId,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        code,
        offset,
        limit: DRILL_PAGE,
        withoutReceiptOnly: missingOnly,
      });
      if (isErr(body)) return null;
      return parseVatPeriodChecks(body)?.drill ?? null;
    },
    [client, workspaceId, period],
  );

  const openZiffer = useCallback(
    async (code: string, missingOnly: boolean) => {
      const token = (drillToken.current += 1);
      setExpanded(code);
      setDrill({ loading: true, failed: false, entries: [], total: 0, onlyMissing: missingOnly });
      const page = await readDrill(code, 0, missingOnly);
      // Overtaken by a newer read: `undefined`, distinct from a failed read (`null`) and from an empty page.
      if (token !== drillToken.current) return undefined;
      if (page === null) {
        setDrill({ loading: false, failed: true, entries: [], total: 0, onlyMissing: missingOnly });
        return null;
      }
      setDrill({ loading: false, failed: false, entries: page.rows, total: page.total, onlyMissing: missingOnly, sum: page.sum });
      return page.rows;
    },
    [readDrill],
  );

  const toggleZiffer = useCallback(
    async (code: string) => {
      if (expanded === code) {
        drillToken.current += 1;
        setExpanded(null);
        setDrill(null);
        setSelectedEntryId(null);
        return;
      }
      setSelectedEntryId(null);
      await openZiffer(code, onlyMissing);
    },
    [expanded, onlyMissing, openZiffer],
  );

  const loadMore = useCallback(async () => {
    if (expanded === null || drill === null) return;
    const token = drillToken.current;
    setDrill({ ...drill, loadingMore: true });
    const page = await readDrill(expanded, drill.entries.length, drill.onlyMissing === true);
    if (token !== drillToken.current) return;
    setDrill((cur) =>
      cur === null
        ? cur
        : { ...cur, loadingMore: false, entries: page === null ? cur.entries : [...cur.entries, ...page.rows], total: page?.total ?? cur.total, sum: page?.sum ?? cur.sum },
    );
  }, [drill, expanded, readDrill]);

  const drillActions: DrillActions = {
    selectedId: selectedEntryId,
    onSelect: (entryId) => {
      setSide(null);
      setSelectedEntryId((cur) => (cur === entryId ? null : entryId));
    },
    onMore: () => void loadMore(),
  };
  const selectedEntry =
    drill?.entries.find((e) => e.id === selectedEntryId) ?? (pinnedEntry !== null && pinnedEntry.id === selectedEntryId ? pinnedEntry : null);

  // --- D272: the bookings without a receipt, in form order -----------------------------------------
  const missingSet = useMemo(() => new Set(checks?.withoutReceipt.entryIds ?? []), [checks]);
  /**
   * The return as the form draws it: a turnover Ziffer's bookings narrowed to its drill set (`checks.ziffern`), so
   * its count mark, its walk and its drill all read the same bookings. An intersection, so checks of another period
   * can only narrow, never add.
   */
  const formView = useMemo(() => {
    if (view === null || checks === null) return view;
    const sets = checks.ziffern;
    return {
      ...view,
      lines: view.lines.map((l) => {
        const own = sets[l.code];
        if (own === undefined || own.length === l.entryIds.length) return l;
        const keep = new Set(own);
        return { ...l, entryIds: l.entryIds.filter((id) => keep.has(id)) };
      }),
    };
  }, [view, checks]);
  /**
   * The Ziffern with a booking missing its receipt, in the order the form draws them. ONE BOOKING IS WALKED ONCE
   * (round 4): a booking two Ziffern carry (the Bezugsteuer in 383 and in 400) belongs to the first, so `ids` holds
   * only the bookings no earlier Ziffer has, and the counts add up to the engine's deduped `withoutReceipt.count`.
   */
  const missingCodes = useMemo(() => {
    if (formView === null || missingSet.size === 0) return [] as { code: string; count: number; ids: ReadonlySet<string> }[];
    const order = renderForm(formView).flatMap((sec) => [...sec.rows, ...sec.subRows]);
    const out: { code: string; count: number; ids: ReadonlySet<string> }[] = [];
    const walked = new Set<string>();
    for (const row of order) {
      // Never a total: Ziffer 200 and the declared sums repeat bookings their detail lines already carry.
      if (row.legacy === true || row.declared === true || row.code === '200' || out.some((o) => o.code === row.code)) continue;
      const ids = new Set(row.entryIds.filter((id) => missingSet.has(id) && !walked.has(id)));
      for (const id of ids) walked.add(id);
      if (ids.size > 0) out.push({ code: row.code, count: ids.size, ids });
    }
    return out;
  }, [formView, missingSet]);

  /** A Ziffer's own bookings in the walk: with the chip on, only those no earlier Ziffer already walked. */
  const ownRows = useCallback(
    <T extends { id: string }>(code: string | null, rows: readonly T[]): T[] => {
      if (!onlyMissing) return [...rows];
      const own = missingCodes.find((m) => m.code === code)?.ids;
      return own === undefined ? [] : rows.filter((r) => own.has(r.id));
    },
    [missingCodes, onlyMissing],
  );
  const walkRows = useMemo(() => (drill === null ? [] : ownRows(expanded, drill.entries)), [drill, expanded, ownRows]);

  /** The booking's place in the walk: the Ziffer's list, or (with the chip on) every booking without a receipt. */
  const position = useMemo(() => {
    if (drill === null || selectedEntryId === null) return null;
    const at = walkRows.findIndex((e) => e.id === selectedEntryId);
    if (at < 0) return null;
    if (!onlyMissing) return { index: at, total: drill.total };
    let before = 0;
    for (const m of missingCodes) {
      if (m.code === expanded) break;
      before += m.count;
    }
    // The same deduped set as the chip: the engine's count, never a per-Ziffer sum that counts a booking twice.
    return { index: before + at, total: checks?.withoutReceipt.count ?? missingCodes.reduce((a, m) => a + m.count, 0) };
  }, [checks, drill, expanded, missingCodes, onlyMissing, selectedEntryId, walkRows]);

  /** Opens a Ziffer's bookings without a receipt and selects its first (or, walking back, its last) own one. */
  const openMissingIn = useCallback(
    async (code: string, last = false) => {
      const rows = await openZiffer(code, true);
      // A newer read owns the drill: nothing to select here, and the caller must not walk on past it.
      if (rows === undefined) return true;
      const own = rows === null ? [] : ownRows(code, rows);
      if (own.length === 0) return false;
      setSelectedEntryId(own[last ? own.length - 1 : 0]!.id);
      return true;
    },
    [openZiffer, ownRows],
  );

  /**
   * One step in the walk (the panel's arrows, the arrow keys): the next booking in the open Ziffer, and with the
   * «ohne Beleg» chip on, across Ziffern in form order ("1 von 6" counts all of them).
   */
  const walk = useCallback(
    (dir: 1 | -1) => {
      if (drill === null || selectedEntryId === null) return;
      const at = walkRows.findIndex((e) => e.id === selectedEntryId);
      const next = at < 0 ? undefined : walkRows[at + dir];
      if (next !== undefined) {
        setSelectedEntryId(next.id);
        document.querySelector<HTMLElement>(`.vr-drill-entry[data-entry="${CSS.escape(next.id)}"]`)?.focus();
        return;
      }
      if (!onlyMissing) return;
      const here = missingCodes.findIndex((m) => m.code === expanded);
      const target = missingCodes[here + dir];
      if (target !== undefined) void openMissingIn(target.code, dir === -1);
    },
    [drill, expanded, missingCodes, onlyMissing, openMissingIn, selectedEntryId, walkRows],
  );

  // r-keys: the arrow keys walk the bookings while the receipt is open; Escape closes it.
  useEffect(() => {
    if (selectedEntryId === null || drill === null) return undefined;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (event.key === 'Escape') {
        setSelectedEntryId(null);
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      walk(event.key === 'ArrowDown' ? 1 : -1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drill, selectedEntryId, walk]);

  /**
   * A file was attached (the existing attachment upload of Bank and Journal, `LinkedFiles`): the checks recount at
   * once, so the chip and the Ziffer's clip update. With the chip on, the booking leaves the list and the next one
   * without a receipt is selected; at zero the chip goes and the form is whole again.
   */
  const receiptChanged = useCallback(() => {
    setReceiptNonce((n) => n + 1);
    void loadChecks();
    if (expanded === null || drill === null) return;
    const id = selectedEntryId;
    if (!onlyMissing) {
      setDrill({ ...drill, entries: drill.entries.map((e) => (e.id === id ? { ...e, receiptCount: (e.receiptCount ?? 0) + 1, needsReceipt: false } : e)) });
      return;
    }
    const at = Math.max(0, walkRows.findIndex((e) => e.id === id));
    const code = expanded;
    void (async () => {
      const rows = await openZiffer(code, true);
      if (rows === undefined) return; // overtaken: a newer read owns the drill
      const own = rows === null ? [] : ownRows(code, rows).filter((r) => r.id !== id);
      if (own.length > 0) {
        setSelectedEntryId(own[Math.min(at, own.length - 1)]!.id);
        return;
      }
      const here = missingCodes.findIndex((m) => m.code === code);
      for (const m of missingCodes.slice(here + 1)) if (await openMissingIn(m.code)) return;
      drillToken.current += 1;
      setOnlyMissing(false);
      setExpanded(null);
      setDrill(null);
      setSelectedEntryId(null);
    })();
  }, [drill, expanded, loadChecks, missingCodes, onlyMissing, openMissingIn, openZiffer, ownRows, selectedEntryId, walkRows]);

  /** Where each chip ends: the place its problem is fixed (D272, frame §11.3). */
  const onChip = useCallback(
    (id: ChipId) => {
      if (id === 'bank') {
        if (period === null) return;
        const q = new URLSearchParams({ tab: 'open', from: period.periodStart, to: period.periodEnd });
        navigate(`/bank?${q.toString()}`, { state: backState(`/mwst?period=${encodeURIComponent(period.label)}`, `MWST ${periodTitle(period.label)}`) });
        return;
      }
      // The feed's deviations are resolved in the Umsatz review (A42/A43: book, ignore, handled outside), not here.
      if (id === 'feed') {
        if (period === null) return;
        const q = new URLSearchParams({ from: period.periodStart, to: period.periodEnd });
        navigate(`/umsatz?${q.toString()}`, { state: backState(`/mwst?period=${encodeURIComponent(period.label)}`, `MWST ${periodTitle(period.label)}`) });
        return;
      }
      if (id === 'miss') {
        setSide(null);
        if (onlyMissing) {
          drillToken.current += 1;
          setOnlyMissing(false);
          setExpanded(null);
          setDrill(null);
          setSelectedEntryId(null);
          return;
        }
        setOnlyMissing(true);
        const first = missingCodes[0];
        if (first !== undefined) void openMissingIn(first.code);
        return;
      }
      setSelectedEntryId(null);
      setSide((cur) => (cur === id ? null : id));
    },
    [missingCodes, navigate, onlyMissing, openMissingIn, period],
  );

  // --- filing ----------------------------------------------------------------------------------
  const confirmFiling = useCallback(async () => {
    if (workspaceId === null || selected === null) return;
    setFilingPending(true);
    setFilingFailed(false);
    const { body } = await client.call('vat_mark_filed', {
      workspaceId,
      period: selected,
      // Derived from the period, so a replay from a second window is the same key and the engine
      // collapses it to the existing lock rather than minting a second one.
      idempotencyKey: `vat_filed:${workspaceId}:${selected}`,
    });
    setFilingPending(false);
    if (isErr(body)) {
      setFilingFailed(true);
      return;
    }
    setConfirming(false);
    await loadPeriods();
    await loadReturn();
  }, [client, loadPeriods, loadReturn, selected, workspaceId]);

  // A failed write belongs to the attempt that failed: a dialog opened afresh starts clean, so
  // "Die Periode konnte nicht gesperrt werden" never greets a period nobody has tried to file yet.
  const openFiling = useCallback(() => {
    setFilingFailed(false);
    setConfirming(true);
  }, []);

  // --- S7, the export ---------------------------------------------------------------------------
  // Called unconditionally, with the empty string standing in until a workspace and a period exist:
  // the BUTTON is what is conditional, and it renders only once the return has computed.
  // G22 (D127): the checklist run behind this period, for the strip's "exportiert am" / "bestätigt am"
  // and for completing the export item after a successful export.
  const canManageChecklists = useCan(CAP.manageChecklists);
  const checklist = useChecklistRun(workspaceId, period?.periodStart ?? null, canManageChecklists);
  const exportState = useVatExport({
    workspaceId: workspaceId ?? '',
    periodStart: period?.periodStart ?? '',
    periodEnd: period?.periodEnd ?? '',
    onExported: checklist.completeExport,
  });

  const selectPeriod = (label: string) => {
    // A drill still loading for the period being left must not open under the new one.
    drillToken.current += 1;
    setSelected(label);
    setExpanded(null);
    setDrill(null);
    setSelectedEntryId(null);
    setSide(null);
    setOnlyMissing(false);
  };

  if (workspaceId === null) return <NoWorkspaceState />;

  const bridge = view === null ? null : bridgeOf(view);
  const status = period === null ? null : statusOf(period, todayIso());
  const filed = status === 'filed';

  /**
   * "ALS EINGEREICHT MARKIEREN" JOINS THE HEADER FROM STEP 4 ON (D152, the owner's pick): once the
   * export verb has answered with a file for this period (this session), or the G22 run holds the
   * engine's export evidence or the human's ePortal attestation. Before that the header carries the
   * export, which is the act that comes first, and nothing that reads like a Submit beside it.
   *
   * FILING WITHOUT A TILL EXPORT IS LEGITIMATE, SO IT STAYS REACHABLE. `markVatPeriodFiled` checks no
   * export at all: it applies A03's `vat_filed` hard lock month by month, and nothing in the engine
   * ties it to `vat_export_ech0217`. That is right, because the export's own `byHand` refusals send the
   * filer to the ePortal by hand (a Ziffer eCH-0217 v2.0.0 has no field for, three or more
   * Saldosteuersätze, a non-CHF book), and a period can be filed on the portal from the paper form
   * whatever TILL did. So before step 4 the very same action, the same dialog and the same verb, sits
   * one level down in the header's overflow, and from step 4 on it is the header's secondary button.
   * Never both: one action, one place. A running period offers it nowhere (it was a disabled button
   * before): the journey line says the period is still running and its (i) says why.
   */
  const exportedForPeriod = exportState.exported || (checklist.run?.exportedAt ?? null) !== null;
  const attestedForPeriod = (checklist.run?.attestedAt ?? null) !== null;
  const offerFiling = !filed && view !== null && canFile && status !== 'open';
  const filingInHeader = offerFiling && (exportedForPeriod || attestedForPeriod);
  const sections = formView === null ? [] : renderForm(formView);

  // Only ever ONE of these is set. The two reads are sequential and the second cannot start until
  // the first named a period, so the return's own refusal is preferred purely for reading order.
  const shownRefusal = refusal ?? periodsRefusal;

  // D272: the problems the chips draw, each only when it exists.
  const feed = view?.settlement ?? null;
  const chipFacts: ChipFacts = {
    missing: checks?.withoutReceipt.count ?? 0,
    bookings: checks?.bookings ?? 0,
    openBankLines: checks?.openBankLines ?? 0,
    differenceMinor: bridge !== null && bridge.kind === 'open' ? bridge.unexplainedMinor : 0,
    feedDeviations: feed === null ? 0 : feed.missingCount + feed.doubleCount + feed.amendedCount + feed.overrideCheckCount,
    roundingMinor: exportState.crossCheck?.differenceMinor ?? null,
  };
  const pressedChip: ChipId | null = onlyMissing ? 'miss' : side;
  // The docked panel (the receipt as a panel, or a chip's panel) keeps the form on screen beside it.
  const panelOpen = side !== null || (selectedEntry !== null && receiptMode === 'panel');

  return (
    <section className={periodsLeft ? 'vr vr--periods-left' : 'vr'}>
      <SurfaceHeader
        title={t('vat.return.title')}
        subtitle={
          view === null || period === null
            ? t('vat.return.subtitlePending')
            : t('vat.return.subtitle', {
                method: t(`vat.return.method.${view.method}`),
                timing: t(`vat.return.timing.${view.timing}`),
              })
        }
        help={<SurfaceHelp surface="VatReturn" />}
        toolbar={
          // The picker stays in both layouts: beside the period list CSS shows it only on a narrow window,
          // where the list folds away (the phone keeps one period button).
          <PeriodPicker
            periods={periods}
            loading={periodsLoading}
            failed={periodsFailed}
            selected={selected}
            onSelect={(label) => selectPeriod(label)}
            onRetry={() => void loadPeriods()}
          />
        }
        actions={
          <>
            <PageViewMenu keys={VIEW_KEYS} allHref="/my-settings?area=vat" icon="customize" name={t('vat.return.view')} />
            {/* `.btn--secondary` and NOT `.btn--primary`, per owner decision W3: this applies an
                irreversible A03 hard lock, and the solid accent fill belongs to the export beside it. */}
            {filingInHeader && (
              <button type="button" className="btn btn--secondary btn--sm" onClick={openFiling}>
                {t('vat.return.markFiled')}
              </button>
            )}
            {offerFiling && !filingInHeader && (
              <OverflowMenu
                className="vr-more"
                label={t('vat.return.markFiledMore')}
                items={[{ key: 'markFiled', label: t('vat.return.markFiled'), onSelect: openFiling }]}
              />
            )}
            {/* LAST in the row and the one solid `.btn--primary` here (W3). It renders only once the
                return has computed, because a file can only be built from figures that exist, and it
                stays available on a FILED period: the lock does not stop you fetching the file again. */}
            {view !== null && period !== null && (
              <VatExportButton working={exportState.working} onRun={() => void exportState.run()} />
            )}
          </>
        }
      />

      <div className={periodsLeft ? 'vr-layout vr-layout--periods' : 'vr-layout'}>
      {periodsLeft && (
        <PeriodList periods={periods} selected={selected} amounts={amounts} currency={currency} onSelect={selectPeriod} />
      )}
      <div className="vr-main">
      {/* The outcome renders in the body rather than under the toolbar: a refusal that names an ESTV
          Ziffer and a next step needs the full measure to be read, not a right-aligned column. */}
      <VatExportOutcome
        refusal={exportState.refusal}
        crossCheck={exportState.crossCheck}
        currency={currency}
        onReload={() => void loadReturn()}
        onInvestigate={(code) => void toggleZiffer(code)}
        onRetry={() => void exportState.run()}
      />

      {/* The filed state in one line (D152). A07 persists no return, so the figures below are
          recomputed, and corrections run through the annual reconciliation: both are the honest
          disclosure of a real property of the read model, and both sit one (i) away, in words. */}
      {filed && period !== null && (
        <p className="vr-filed" role="note">
          <LockGlyph className="vr-filed-glyph" />
          <span className="vr-filed-title">{t('vat.return.filedBanner', { period: periodTitle(period.label) })}</span>
          <span className="vr-filed-info">
            <IconButton
              icon="info"
              small
              placement="bottom"
              name={t('vat.return.filedInfo')}
              context={`${t('vat.return.filedRecomputed')} ${t('vat.return.filedCorrection')}`}
            />
          </span>
        </p>
      )}

      {/* D272: the head card (period, due date, amount, the six steps, the problem chips), then the form. With the
          docked panel open it folds to one line that never wraps (period, state glyph, date, chips, amount). */}
      {period !== null && panelOpen && (
        <div className="vr-minihead">
          <span className="vr-head-period">{periodTitle(period.label)}</span>
          {filed && <LockGlyph className="vr-minihead-state" />}
          <DueDate workspaceId={workspaceId} period={period} canExtend={canFile} compact onChanged={() => void loadPeriods()} />
          <ProblemChips facts={chipFacts} currency={currency} pressed={pressedChip} compact onChip={onChip} />
          {view !== null && (
            <span className="vr-head-amount t-money">{formatMoney(view.payableMinor - view.creditMinor, currency)}</span>
          )}
        </div>
      )}
      {period !== null && !panelOpen && (
        <div className="vr-card">
          <div className="vr-card-head">
            <span className="vr-head-period">{periodTitle(period.label)}</span>
            <DueDate workspaceId={workspaceId} period={period} canExtend={canFile} onChanged={() => void loadPeriods()} />
            {view !== null && (
              <span className="vr-head-amount t-money">
                {formatMoney(view.creditMinor > 0 ? view.creditMinor : view.payableMinor, currency)}
              </span>
            )}
          </div>

          {stepsPref !== 'folded' && (
            <JourneyLine
              computed={view !== null}
              checked={bridge !== null && (bridge.kind === 'match' || bridge.kind === 'notApplicable')}
              exportedNow={exportState.exported}
              marked={filed}
              running={status === 'open'}
              run={checklist.run}
              settlement={settlementState}
            />
          )}

          {/* Step 6, the MWST-Saldierung (A38): the one click of the step, no Saldierung block on the page. */}
          {shownRefusal === null && view !== null && (
            <Settlement
              key={period.label}
              variant="step"
              workspaceId={workspaceId}
              period={period.label}
              filed={filed}
              currency={currency}
              canPost={canPost}
              onOpenEntry={(entryId) => setOpenEntryId(entryId)}
              onState={setSettlementState}
            />
          )}

          {view !== null && <ProblemChips facts={chipFacts} currency={currency} pressed={pressedChip} onChip={onChip} />}
        </div>
      )}

      {failed && <ErrorBanner onRetry={() => void loadReturn()} />}

      {/* The skeleton covers BOTH reads. `vat_return` cannot start until `vat_periods` has said
          which period exists, so a surface that only tracked the second read would show a bare page
          for the whole first one. */}
      {(loading || periodsLoading) && (
        <div className="vr-form">
          <Skeleton rows={8} height={32} />
          <Skeleton rows={5} height={32} />
        </div>
      )}

      {!loading && !periodsLoading && shownRefusal !== null && <RefusalPanel refusal={shownRefusal} />}

      {!loading && !periodsLoading && shownRefusal === null && view !== null && (
        <>
          {view.empty && (
            <EmptyState title={t('vat.return.empty')} hint={t('vat.return.emptyHint')} action={{ label: t('vat.return.emptyCta'), to: '/journal' }} />
          )}

          <div className={panelOpen ? 'vr-work vr-work--receipt' : 'vr-work'}>
            <FormLineTable
              sections={sections}
              currency={currency}
              expanded={expanded}
              drill={drill}
              onToggle={(code) => void toggleZiffer(code)}
              onOpenEntry={(entryId) => setOpenEntryId(entryId)}
              saldo={view.method === 'saldo'}
              actions={drillActions}
              formRows={formRowsPref === 'all' ? 'all' : 'with_value'}
              look={formLookPref === 'list' ? 'list' : 'estv'}
              rates={new Map(view.lines.map((l) => [l.code, l.rateBp] as const))}
              labels={formLabelsPref === 'official' ? 'official' : 'short'}
              missing={missingSet}
              onlyMissing={onlyMissing}
            />
            {side !== null && (
              <aside className="vr-receipt vr-receipt--panel vr-side" aria-label={t(`vat.return.side.${side}`, { period: periodTitle(period?.label ?? '') })}>
                <header className="vr-receipt-head">
                  <span className="vr-receipt-title">{t(`vat.return.side.${side}`, { period: periodTitle(period?.label ?? '') })}</span>
                  <span className="vr-receipt-actions">
                    <IconButton icon="close" small context={t('vat.return.receipt.keys')} onClick={() => setSide(null)} />
                  </span>
                </header>
                <div className="vr-receipt-body">
                  {side === 'diff' && bridge !== null && (
                    <Abstimmung bridge={bridge} currency={currency} onInvestigate={() => void toggleZiffer(firstDrillable(view))} />
                  )}
                  {side === 'diff' && checks?.difference != null && (
                    <DifferenceRows
                      difference={checks.difference}
                      currency={currency}
                      onOpen={(row) => {
                        setPinnedEntry({ id: row.id, date: row.date, ref: row.ref, description: row.description });
                        setSide(null);
                        setSelectedEntryId(row.id);
                      }}
                    />
                  )}
                  {side === 'round' && exportState.crossCheck !== null && (
                    <>
                      <dl className="vr-facts">
                        <dt>{t('vat.return.side.roundEstv')}</dt>
                        <dd className="t-money">{formatMoney(exportState.crossCheck.recomputedTaxMinor, currency)}</dd>
                        <dt>{t('vat.return.side.roundBooks')}</dt>
                        <dd className="t-money">{formatMoney(exportState.crossCheck.engineTaxMinor, currency)}</dd>
                        <dt>{t('vat.return.side.roundDiff')}</dt>
                        <dd className="t-money">{formatMoney(exportState.crossCheck.differenceMinor, currency)}</dd>
                      </dl>
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => void toggleZiffer('303')}>
                        {t('vat.return.side.roundOpen')}
                      </button>
                    </>
                  )}
                </div>
              </aside>
            )}
            {selectedEntry !== null && (
              <ReceiptPanel
                key={selectedEntry.id}
                workspaceId={workspaceId}
                entry={selectedEntry}
                mode={receiptMode}
                reloadKey={receiptNonce}
                onChanged={receiptChanged}
                onOpenEntry={(entryId) => setOpenEntryId(entryId)}
                onClose={() => setSelectedEntryId(null)}
                ziffer={expanded}
                currency={currency}
                position={position}
                onWalk={walk}
              />
            )}
          </div>

        </>
      )}

      </div>
      </div>

      {confirming && view !== null && period !== null && (
        <MarkFiledDialog
          period={period.label}
          periodStart={period.periodStart}
          periodEnd={period.periodEnd}
          payableMinor={view.payableMinor}
          creditMinor={view.creditMinor}
          currency={currency}
          unexplainedMinor={bridge === null ? 0 : bridge.unexplainedMinor}
          pending={filingPending}
          failed={filingFailed}
          onConfirm={() => void confirmFiling()}
          onCancel={() => setConfirming(false)}
        />
      )}

      {openEntryId !== null && (
        <EntryDrawer
          mode="view"
          entryId={openEntryId}
          canPost={false}
          onClose={() => setOpenEntryId(null)}
          onWritten={() => setOpenEntryId(null)}
        />
      )}
    </section>
  );
}

/**
 * The Ziffer the "check the VAT account entries" control opens.
 *
 * The bridge's difference lives on the OUTPUT side, so the first output Ziffer carrying entries is
 * where the operator's investigation starts. It is not a filtered list of exactly the unattributed
 * movements: the engine attributes nothing, so no such list exists to build. Sending the operator to
 * the entries behind the figure the check compared is the honest approximation, and the copy asks
 * them to check the VAT-account entries rather than promising a pre-filtered answer.
 */
function firstDrillable(view: VatReturnView): string {
  const output = view.lines.find((l) => l.taxMinor !== 0 && l.entryIds.length > 0);
  return output?.code ?? view.lines[0]?.code ?? '';
}

export default VatReturn;
