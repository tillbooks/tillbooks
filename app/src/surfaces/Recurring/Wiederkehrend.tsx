/**
 * D234 W3: THE WIEDERKEHREND PAGE, layout A "Liste mit Zeile" (the owner's pick, 24.11.2026,
 * `docs/planning/artifacts/wiederkehrend-options.html?solo=A`). One page at `/recurring`: Serien and Mandate as tabs,
 * each the list it always was (a row opens in place), the «Offen» line above the tabs, the page gear.
 *
 *  - «Offen» counts what needs the person: a Serie whose last run failed or waits behind a locked period, a Mandat
 *    whose last period failed to draft. Pressed, both tabs show only those. Absent when nothing is open.
 *  - The head shows what recurs per month, net (`recurring_summary`, US-A12.36), by `recurring.show_monthly_total`.
 *  - The gear (`PageViewMenu`) carries the person keys, and «Spalten» for the list on screen (`recurring.columns`,
 *    `retainers.columns`, US-A12.33: the shared list writes them). `recurring.page_layout` is registered with its later values
 *    `runs` and `contracts`; only `list` is built, so every value shows this page.
 *  - «Lager» stands beside them for a person whose view of the stock repeats is «Je Wiederholung»: `StockRepeats`, with its own
 *    head tools; the monthly total and the «Offen» line are about invoices and stay away there.
 *  - The Mandate are B04's, read under `billing.read`: without it the tab and its «Offen» count are absent (the
 *    summary leaves their fees out itself, `mandateOmitted`).
 *
 * The tabs mount the existing surfaces (`Recurring`, `Retainers`) embedded, so every verb, refusal and test of theirs
 * holds here unchanged. Money is the engine's: the page formats integer Rappen, it adds nothing up.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { useI18n, formatMoney } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { usePref } from '../../lib/prefs';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useLandingTab } from '../../lib/page-access';
import { useSetting } from '../../lib/useSetting';
import { WarnTriangleGlyph } from '../../components/icons';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tabs } from '../../components/Tabs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Recurring, isOpenSchedule, type ScheduleDto } from './Recurring';
import { Retainers } from '../Time/Retainers';
import StockRepeats from '../StockRepeats';
import { parseRepeatIds } from '../StockRepeats/repeats';
import { RETAINER_LIST_COLUMNS } from '../../../../src/core/customization/prefDefs/recurring.js';
import './Wiederkehrend.css';

/** The columns a stored list names, known ones only, in the fixed order (an unknown member is ignored). */
export function shownColumns(stored: unknown, known: readonly string[]): string[] {
  const list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : [...known];
  return known.filter((c) => list.includes(c));
}

interface Counts {
  /** Null when the list could not be read: no count is shown then, never a 0. */
  serien: number | null;
  mandate: number | null;
  openSerien: number;
  openMandate: number;
  monthlyMinor: number | null;
  baseCurrency: string;
}

export function Wiederkehrend() {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [chosen, setTab] = useState<'serien' | 'mandate' | 'lager' | null>(() => (params.get('tab') === 'lager' ? 'lager' : null));
  const [repeats, setRepeats] = useState<number | null>(null);
  const [openOnly, setOpenOnly] = useState(false);
  // The Serien tab puts its search, its rare acts and «Neue Serie» here, so the page has one head row.
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null);
  const [actSlot, setActSlot] = useState<HTMLElement | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [showTotal] = usePref<string>('recurring.show_monthly_total');
  const [mandateColumns] = usePref<string[]>('retainers.columns');
  const { can } = useCapabilities();
  const canMandate = can(CAP.billingRead);
  // The repeats of the stock stand here as a third tab for a person who chose «Je Wiederholung» (J02 US-J02.8, the owner's pick).
  const [repeatsView] = usePref<string>('inventory.repeats_view');
  const repeatsOn = useSetting(workspaceId, 'stock.repeats') === 'on';
  const lager = repeatsView === 'per_repeat' && repeatsOn && can(CAP.readMasterData);
  const known = ['serien', ...(canMandate ? ['mandate'] : []), ...(lager ? ['lager'] : [])] as readonly ('serien' | 'mandate' | 'lager')[];
  const tab = useLandingTab('recurring', known, chosen === 'lager' && !lager ? null : chosen);
  // Another form chosen in the tab's own gear, or the repeats switched off there: the repeats go back to their page, and the person with them.
  const wasLager = useRef(false);
  useEffect(() => {
    if (tab === 'lager') wasLager.current = true;
    else if (chosen !== 'lager') wasLager.current = false;
    else if (wasLager.current && !lager) navigate('/stock-repeats', { replace: true });
  }, [tab, chosen, lager, navigate]);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const [serienRes, mandateRes, summaryRes] = await Promise.all([
      client.call('list_recurring_schedules', { workspaceId }),
      canMandate ? client.call('retainer_list', { workspaceId }) : Promise.resolve(undefined),
      client.call('recurring_summary', { workspaceId }),
    ]);
    const serienRead = serienRes !== undefined && !isErr(serienRes.body);
    const mandateRead = mandateRes === undefined || !isErr(mandateRes.body);
    const schedules = !serienRead ? [] : (((serienRes.body as { schedules?: ScheduleDto[] }).schedules ?? []) as ScheduleDto[]);
    const retainers =
      mandateRes === undefined || isErr(mandateRes.body)
        ? []
        : (((mandateRes.body as { retainers?: { status?: string; lastRun?: { outcome?: string } | null }[] }).retainers ?? []) as {
            status?: string;
            lastRun?: { outcome?: string } | null;
          }[]);
    const summary = summaryRes === undefined || isErr(summaryRes.body) ? null : (summaryRes.body as { totalMinor?: number; baseCurrency?: string });
    setCounts({
      serien: serienRead ? schedules.length : null,
      mandate: mandateRead ? retainers.length : null,
      openSerien: schedules.filter(isOpenSchedule).length,
      openMandate: retainers.filter((r) => r.lastRun?.outcome === 'failed').length,
      monthlyMinor: typeof summary?.totalMinor === 'number' ? summary.totalMinor : null,
      baseCurrency: typeof summary?.baseCurrency === 'string' ? summary.baseCurrency : 'CHF',
    });
  }, [client, workspaceId, canMandate]);

  useEffect(() => {
    void load();
  }, [load, tab]);
  // The tab names how many repeats there are, before anybody opens it.
  useEffect(() => {
    if (!lager || workspaceId === null) return;
    void client.call('stock_repeat_list', { workspaceId }).then((res) => {
      if (!isErr(res.body)) setRepeats(parseRepeatIds(res.body).length);
    });
  }, [client, workspaceId, lager]);

  const open = counts === null ? 0 : counts.openSerien + counts.openMandate;
  const gear = (
    <PageViewMenu
      keys={['recurring.show_monthly_total', 'recurring.form_change', 'recurring.form_contract', 'recurring.bulk_actions']}
      allHref="/my-settings?area=recurring"
    />
  );

  const panel =
    tab === 'lager' ? (
      <StockRepeats headSlots={{ tools: toolsSlot, act: actSlot }} onCount={setRepeats} />
    ) : tab === 'serien' || !canMandate ? (
      <Recurring embedded headSlots={{ tools: toolsSlot, act: actSlot }} openOnly={openOnly} />
    ) : (
      <Retainers embedded openOnly={openOnly} visibleColumns={shownColumns(mandateColumns, RETAINER_LIST_COLUMNS)} />
    );

  return (
    <section className="wiederkehrend">
      <SurfaceHeader
        title={t('wiederkehrend.title')}
        titleAside={
          tab !== 'lager' && showTotal !== 'off' && counts !== null && counts.monthlyMinor !== null ? (
            <span className="wiederkehrend__monthly" title={t('wiederkehrend.monthlyHint')}>
              <span className="wiederkehrend__monthlyLabel">{t('wiederkehrend.monthly')}</span>{' '}
              <b className="wiederkehrend__monthlyValue">{formatMoney(counts.monthlyMinor, counts.baseCurrency)}</b>
            </span>
          ) : undefined
        }
        actions={
          <>
            <span ref={setToolsSlot} className="wiederkehrend__slot" />
            {tab !== 'lager' && gear}
            <span ref={setActSlot} className="wiederkehrend__slot" />
          </>
        }
        {...(tab === 'lager' ? {} : { help: <SurfaceHelp surface="Recurring" /> })}
      />

      {tab !== 'lager' && open > 0 && counts !== null ? (
        <button type="button" className="wiederkehrend__open" aria-pressed={openOnly} onClick={() => setOpenOnly((v) => !v)}>
          <WarnTriangleGlyph size={16} aria-hidden="true" /> <b>{t('wiederkehrend.open', { n: String(open) })}</b>{' '}
          {counts.serien !== null && counts.mandate !== null ? (
            <span className="wiederkehrend__openDetail">{t('wiederkehrend.openDetail', { serien: String(counts.openSerien), mandate: String(counts.openMandate) })}</span>
          ) : null}
        </button>
      ) : null}

      <Tabs
        label={t('wiederkehrend.tabs')}
        activeId={tab}
        onChange={(id) => setTab(id === 'mandate' || id === 'lager' ? id : 'serien')}
        look={lager ? 'line' : 'pill'}
        tabs={[
          { id: 'serien', label: counts === null || counts.serien === null ? t('wiederkehrend.tab.serien') : `${t('wiederkehrend.tab.serien')} ${counts.serien}` },
          ...(canMandate
            ? [{ id: 'mandate', label: counts === null || counts.mandate === null ? t('wiederkehrend.tab.mandate') : `${t('wiederkehrend.tab.mandate')} ${counts.mandate}` }]
            : []),
          ...(lager ? [{ id: 'lager', label: repeats === null ? t('wiederkehrend.tab.lager') : `${t('wiederkehrend.tab.lager')} ${repeats}` }] : []),
        ]}
      >
        {panel}
      </Tabs>
    </section>
  );
}

export default Wiederkehrend;
