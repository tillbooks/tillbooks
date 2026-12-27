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
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useLocation,
  useSearchParams,
} from 'react-router-dom';

import {
  useClient,
} from '../../lib/client-context';
import {
  isErr,
} from '../../lib/client';
import {
  useWorkspaceId,
} from '../../app/workspace';
import {
  useT,
} from '../../i18n';
import {
  SurfaceHelp,
} from '../../components/SurfaceHelp';
import {
  SurfaceHeader,
} from '../../components/SurfaceHeader';
import {
  NoWorkspaceState,
} from '../../components/states';
import {
  usePref,
} from '../../lib/prefs';
import {
  PageViewMenu,
} from '../../components/PageViewMenu';
import {
  PeriodList,
} from './PeriodList';
import {
  PeriodPicker,
  type Picking,
} from './PeriodPicker';
import {
  VAT_PERIOD_LABEL,
  vatPeriodBounds,
} from '../../lib/vatPeriodLabel';
import {
  parseCompanyFacts,
  parseVatPeriods,
  parseVatReturn,
  refusalOf,
  todayIso,
  type Refusal,
  type VatPeriod,
} from './model';
import type { Unit } from './money';
import {
  NOT_FILING,
  NOT_PAYING,
  PeriodPage,
  type AwayFile,
  type FilingState,
  type PaidState,
} from './PeriodPage';
import {
  NO_EXPORT,
  type ExportRun,
} from './VatExport';
import './VatReturn.css';


/** The person settings of the screen (src/core/customization/prefDefs/vat.ts), in the page's order (D272): Perioden, Ziffern, Formular, Bezeichnung, Schritte, Beleg. */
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

const NONE_AWAY: AwayFile[] = [];

/** `?period=`, the ONE name every link to this page uses: a filing label, or null for anything else. */
function askedPeriod(raw: string | null): string | null {
  return raw !== null && VAT_PERIOD_LABEL.test(raw) ? raw : null;
}

/** Does a period hold the last month of another period's label? */
function holdsEndOf(p: { periodStart: string; periodEnd: string }, label: string): boolean {
  const month = vatPeriodBounds(label)?.end.slice(0, 7);
  return month !== undefined && p.periodStart.slice(0, 7) <= month && month <= p.periodEnd.slice(0, 7);
}

function VatReturnSurface() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();

  const [periods, setPeriods] = useState<VatPeriod[]>([]);
  const [periodsLoading, setPeriodsLoading] = useState(true);
  const [periodsFailed, setPeriodsFailed] = useState(false);
  /** US-A05.8: the due dates stand, but nobody said that the company is registered: the link goes to the question. */
  const [registrationOpen, setRegistrationOpen] = useState(false);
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
  const asked = askedPeriod(searchParams.get('period'));
  const [selected, setSelected] = useState<string | null>(asked);
  // A link to another period while the page is open moves it there.
  useEffect(() => {
    if (asked !== null) setSelected(asked);
  }, [asked]);

  /** The book's unit and MWST number. Unknown until read; a figure without a unit when the read is refused. */
  const [currency, setCurrency] = useState<Unit>(null);
  const [companyRead, setCompanyRead] = useState<'waiting' | 'there' | 'refused'>('waiting');
  const [vatNumber, setVatNumber] = useState<string | null>(null);
  const [amounts, setAmounts] = useState<ReadonlyMap<string, number>>(new Map());
  const [layoutPref] = usePref<string>('vat.return_layout');
  const periodsLeft = (layoutPref ?? 'periods_left') === 'periods_left';
  /** US-A07.16: files attached here since the periods were read, per period. Kept beside them, because a changed period reads the return again. */
  const [proofAdded, setProofAdded] = useState<Record<string, number>>({});

  // Where the panel of the period's page docks, and whether one is open.
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [closing, setClosing] = useState(0);
  // The acts of a period whose answer can come after its page is gone.
  const [filings, setFilings] = useState<Record<string, FilingState>>({});
  const [exportRuns, setExportRuns] = useState<Record<string, ExportRun>>({});
  const [paids, setPaids] = useState<Record<string, PaidState>>({});
  const [awayFiles, setAwayFiles] = useState<Record<string, AwayFile[]>>({});
  const [revisions, setRevisions] = useState<Record<string, number>>({});

  /** The year the person went to while no period of it is chosen yet. */
  const [browsed, setBrowsed] = useState<string | null>(null);
  const year = (selected ?? browsed ?? todayIso()).slice(0, 4);
  const [picking, setPicking] = useState<Picking>(false);
  const goToYear = (next: string) => {
    setPeriods([]);
    setSelected(null);
    setBrowsed(next);
  };

  // --- the period list -------------------------------------------------------------------------
  /** Only the LATEST read of the list may write its answer: a slow one of the year before would land on the year now on screen. */
  const periodsToken = useRef(0);

  const loadPeriods = useCallback(async () => {
    const token = (periodsToken.current += 1);
    if (workspaceId === null) {
      setPeriodsLoading(false);
      return;
    }
    setPeriodsLoading(true);
    setPeriodsFailed(false);
    setPeriodsRefusal(null);
    const { body, status } = await client.call('vat_periods', { workspaceId, year, withPaid: true });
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
    setRegistrationOpen(parsed.registrationOpen);
    setProofAdded({});
    // A `?period=` that this year does not have (a quarter in a Saldo book) opens the period holding its last month,
    // and without one the newest ended period.
    setSelected((current) =>
      current === null || parsed.periods.some((p) => p.label === current) ? current : (parsed.periods.find((p) => holdsEndOf(p, current))?.label ?? null),
    );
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
  /**
   * The list of the year on screen now. Whatever is read again BEHIND an answer goes through this and never through the
   * callback the act began with: by then the person may be on another year, and the list of the first would move them back.
   */
  const loadPeriodsNow = useRef(loadPeriods);
  loadPeriodsNow.current = loadPeriods;

  // The base currency is a workspace fact, read rather than assumed: a hardcoded CHF would print
  // the wrong unit on the one screen whose figures go to a tax authority.
  const loadCompany = useCallback(async () => {
    if (workspaceId === null) return;
    const { body } = await client.call('get_company_profile', { workspaceId });
    const facts = isErr(body) ? null : parseCompanyFacts(body);
    setCompanyRead(facts === null ? 'refused' : 'there');
    if (facts === null) return;
    setCurrency(facts.baseCurrency);
    setVatNumber(facts.mwstNo);
  }, [client, workspaceId]);
  useEffect(() => {
    void loadCompany();
  }, [loadCompany]);
  /** A refused read of the company is tried again with every later read of a return. */
  const companyRefused = useRef(false);
  companyRefused.current = companyRead === 'refused';
  const returnRead = useCallback(() => {
    if (companyRefused.current) void loadCompany();
  }, [loadCompany]);

  const period = useMemo(() => periods.find((p) => p.label === selected) ?? null, [periods, selected]);

  // --- r-list-amount: the amount per filed period in the list, one `vat_return` read each ------------------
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
    if (workspaceId === null) return undefined;
    let live = true;
    void Promise.all(
      periods
        .filter((p) => p.filed && p.label !== selectedRef.current)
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
  }, [client, workspaceId, periods]);

  // --- what the page of a period hands up, each time with its own label ---------------------------------
  const listChanged = useCallback(() => loadPeriodsNow.current(), []);
  const late = useCallback((label: string) => {
    void loadPeriodsNow.current();
    setRevisions((all) => ({ ...all, [label]: (all[label] ?? 0) + 1 }));
  }, []);
  const putFiling = useCallback((label: string, patch: Partial<FilingState>) => {
    setFilings((all) => ({ ...all, [label]: { ...(all[label] ?? NOT_FILING), ...patch } }));
  }, []);
  const putExport = useCallback((label: string, change: (current: ExportRun) => ExportRun) => {
    setExportRuns((all) => ({ ...all, [label]: change(all[label] ?? NO_EXPORT) }));
  }, []);
  const putPaid = useCallback((label: string, patch: Partial<PaidState>) => {
    setPaids((all) => ({ ...all, [label]: { ...(all[label] ?? NOT_PAYING), ...patch } }));
  }, []);
  const putAway = useCallback((label: string, file: AwayFile) => {
    setAwayFiles((all) => ({ ...all, [label]: [...(all[label] ?? []), file] }));
  }, []);
  const dropAway = useCallback((label: string, gone: (file: AwayFile) => boolean) => {
    setAwayFiles((all) => (all[label]?.some(gone) === true ? { ...all, [label]: all[label].filter((f) => !gone(f)) } : all));
  }, []);
  const putAmount = useCallback((label: string, amount: number) => {
    setAmounts((prev) => (prev.get(label) === amount ? prev : new Map(prev).set(label, amount)));
  }, []);
  const addProof = useCallback((label: string) => setProofAdded((all) => ({ ...all, [label]: (all[label] ?? 0) + 1 })), []);

  const selectPeriod = (label: string) => {
    if (label === selected) setClosing((n) => n + 1);
    else setSelected(label);
  };

  // A link to a period followed while the page is open (the notice of a booking into a ready return) opens it too.
  const { key: visit } = useLocation();
  const lastVisit = useRef(visit);
  useEffect(() => {
    if (lastVisit.current === visit) return;
    lastVisit.current = visit;
    const asked = searchParams.get('period');
    if (asked !== null) selectPeriod(asked);
  });

  if (workspaceId === null) return <NoWorkspaceState />;

  // Beside the period list CSS shows it only where the list folds away (a narrow window, a phone).
  const picker = (
    <PeriodPicker
      periods={periods}
      loading={periodsLoading}
      failed={periodsFailed}
      selected={selected}
      year={year}
      amounts={amounts}
      currency={currency}
      onYear={goToYear}
      picking={picking}
      setPicking={setPicking}
      onSelect={(label) => selectPeriod(label)}
      onRetry={() => void loadPeriods()}
    />
  );

  return (
    <div className="vr-frame">
    <section className={`vr${periodsLeft ? ' vr--periods-left' : ''}${panelOpen ? ' vr--panel-open' : ''}`}>
      <SurfaceHeader
        title={t('vat.return.title')}
        help={<SurfaceHelp surface="VatReturn" />}
        actions={<PageViewMenu keys={VIEW_KEYS} allHref="/my-settings?area=vat" icon="customize" name={t('vat.return.view')} />}
      />

      <div className={periodsLeft ? 'vr-layout vr-layout--periods' : 'vr-layout'}>
      {periodsLeft && (
        <PeriodList periods={periods} year={year} selected={selected} amounts={amounts} currency={currency} onSelect={selectPeriod} onYear={goToYear} none={!periodsLoading && periods.length === 0 && (!periodsFailed || periodsRefusal?.kind === 'needsConfig')} />
      )}
      <div className="vr-main">
        <PeriodPage
          key={period?.label ?? ''}
          workspaceId={workspaceId}
          period={period}
          periodsLoading={periodsLoading}
          periodsFailed={periodsFailed}
          periodsRefusal={periodsRefusal}
          registrationOpen={registrationOpen}
          currency={currency}
          unitWaits={companyRead === 'waiting'}
          onReturnRead={returnRead}
          awayFiles={period === null ? NONE_AWAY : (awayFiles[period.label] ?? NONE_AWAY)}
          onAwayFile={putAway}
          onAwayGone={dropAway}
          proofAdded={period === null ? 0 : (proofAdded[period.label] ?? 0)}
          closing={closing}
          revision={period === null ? 0 : (revisions[period.label] ?? 0)}
          filing={period === null ? NOT_FILING : (filings[period.label] ?? NOT_FILING)}
          onFiling={putFiling}
          exportRun={period === null ? NO_EXPORT : (exportRuns[period.label] ?? NO_EXPORT)}
          onExport={putExport}
          paid={period === null ? NOT_PAYING : (paids[period.label] ?? NOT_PAYING)}
          onPaid={putPaid}
          picker={picker}
          dock={dock}
          vatNumber={vatNumber}
          onListChanged={listChanged}
          onRetryList={() => void loadPeriods()}
          onLate={late}
          onAmount={putAmount}
          onProof={addProof}
          onPanel={setPanelOpen}
        />
      </div>
      </div>
    </section>
    {/* The docked panel of the period on screen (`PeriodPage`): beside the page, at the full height of the window. */}
    <div className="vr-dock" ref={setDock} />
    </div>
  );
}

export default VatReturn;
