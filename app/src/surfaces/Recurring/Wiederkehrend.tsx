/**
 * D234 W3: THE WIEDERKEHREND PAGE, layout A "Liste mit Zeile" (the owner's pick, 24.11.2026,
 * `docs/planning/artifacts/wiederkehrend-options.html?solo=A`). One page at `/recurring`: Serien and Mandate as tabs,
 * each the list it always was (a row opens in place), the «Offen» line above the tabs, the page gear.
 *
 *  - «Offen» counts what needs the person: a Serie whose last run failed or waits behind a locked period, a Mandat
 *    whose last period failed to draft. Pressed, both tabs show only those. Absent when nothing is open.
 *  - The head shows what recurs per month, net (`recurring_summary`, US-A12.36), by `recurring.show_monthly_total`.
 *  - The gear (`PageViewMenu`) carries the person keys: the monthly total and the columns of both lists
 *    (`recurring.columns`, `retainers.columns`, US-A12.33). `recurring.page_layout` is registered with its later values
 *    `runs` and `contracts`; only `list` is built, so every value shows this page.
 *  - The Mandate are B04's, read under `billing.read`: without it the tab and its «Offen» count are absent (the
 *    summary leaves their fees out itself, `mandateOmitted`).
 *
 * The tabs mount the existing surfaces (`Recurring`, `Retainers`) embedded, so every verb, refusal and test of theirs
 * holds here unchanged. Money is the engine's: the page formats integer Rappen, it adds nothing up.
 */
import { useCallback, useEffect, useState } from 'react';

import { useI18n, formatMoney } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { usePref } from '../../lib/prefs';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { WarnTriangleGlyph } from '../../components/icons';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tabs } from '../../components/Tabs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Recurring, isOpenSchedule, type ScheduleDto } from './Recurring';
import { Retainers } from '../Time/Retainers';
import { RECURRING_LIST_COLUMNS, RETAINER_LIST_COLUMNS } from '../../../../src/core/customization/prefDefs/recurring.js';
import './Wiederkehrend.css';

type Localised = { en: string; 'de-CH': string };

const SERIE_COLUMN_WORDS: Record<string, Localised> = {
  customer: { en: 'Customer', 'de-CH': 'Kunde' },
  interval: { en: 'Cadence', 'de-CH': 'Rhythmus' },
  amount: { en: 'Amount', 'de-CH': 'Betrag' },
  nextRun: { en: 'Next invoice', 'de-CH': 'Nächste Rechnung' },
  status: { en: 'State', 'de-CH': 'Zustand' },
};
const MANDAT_COLUMN_WORDS: Record<string, Localised> = {
  period: { en: 'Period', 'de-CH': 'Periode' },
  fee: { en: 'Fee', 'de-CH': 'Pauschale' },
  burndown: { en: 'Use', 'de-CH': 'Verbrauch' },
  status: { en: 'State', 'de-CH': 'Zustand' },
  since: { en: 'Since', 'de-CH': 'Seit' },
};

/** The columns a stored list names, known ones only, in the fixed order (an unknown member is ignored). */
export function shownColumns(stored: unknown, known: readonly string[]): string[] {
  const list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : [...known];
  return known.filter((c) => list.includes(c));
}

function ColumnChips({ prefKey, known, words, label }: { prefKey: string; known: readonly string[]; words: Record<string, Localised>; label: string }) {
  const { locale } = useI18n();
  const [stored, setStored] = usePref<string[]>(prefKey);
  const on = shownColumns(stored, known);
  const labelId = `${prefKey.replace('.', '-')}-label`;
  return (
    <div className="page-view__choice" data-pref={prefKey}>
      <span className="page-view__label" id={labelId}>
        {label}
      </span>
      <div className="wiederkehrend__chips" role="group" aria-labelledby={labelId}>
        {known.map((c) => {
          const pressed = on.includes(c);
          const w = words[c] as Localised;
          return (
            <button
              key={c}
              type="button"
              className="btn btn--ghost btn--sm wiederkehrend__chip"
              aria-pressed={pressed}
              onClick={() => void setStored(pressed ? on.filter((x) => x !== c) : known.filter((x) => x === c || on.includes(x)))}
            >
              {locale === 'en' ? w.en : w['de-CH']}
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface Counts {
  serien: number;
  mandate: number;
  openSerien: number;
  openMandate: number;
  monthlyMinor: number | null;
  baseCurrency: string;
}

export function Wiederkehrend() {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [tab, setTab] = useState<'serien' | 'mandate'>('serien');
  const [openOnly, setOpenOnly] = useState(false);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [showTotal] = usePref<string>('recurring.show_monthly_total');
  const [serienColumns] = usePref<string[]>('recurring.columns');
  const [mandateColumns] = usePref<string[]>('retainers.columns');
  const { can } = useCapabilities();
  const canMandate = can(CAP.billingRead);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const [serienRes, mandateRes, summaryRes] = await Promise.all([
      client.call('list_recurring_schedules', { workspaceId }),
      canMandate ? client.call('retainer_list', { workspaceId }) : Promise.resolve(undefined),
      client.call('recurring_summary', { workspaceId }),
    ]);
    const schedules = serienRes === undefined || isErr(serienRes.body) ? [] : (((serienRes.body as { schedules?: ScheduleDto[] }).schedules ?? []) as ScheduleDto[]);
    const retainers =
      mandateRes === undefined || isErr(mandateRes.body)
        ? []
        : (((mandateRes.body as { retainers?: { status?: string; lastRun?: { outcome?: string } | null }[] }).retainers ?? []) as {
            status?: string;
            lastRun?: { outcome?: string } | null;
          }[]);
    const summary = summaryRes === undefined || isErr(summaryRes.body) ? null : (summaryRes.body as { totalMinor?: number; baseCurrency?: string });
    setCounts({
      serien: schedules.length,
      mandate: retainers.length,
      openSerien: schedules.filter(isOpenSchedule).length,
      openMandate: retainers.filter((r) => r.lastRun?.outcome === 'failed').length,
      monthlyMinor: typeof summary?.totalMinor === 'number' ? summary.totalMinor : null,
      baseCurrency: typeof summary?.baseCurrency === 'string' ? summary.baseCurrency : 'CHF',
    });
  }, [client, workspaceId, canMandate]);

  useEffect(() => {
    void load();
  }, [load, tab]);

  const open = counts === null ? 0 : counts.openSerien + counts.openMandate;
  const gear = (
    <PageViewMenu
      keys={['recurring.show_monthly_total', 'recurring.columns', 'retainers.columns', 'recurring.form_change', 'recurring.form_contract', 'recurring.bulk_actions']}
      allHref="/my-settings?area=recurring"
      lead={
        <>
          <ColumnChips prefKey="recurring.columns" known={RECURRING_LIST_COLUMNS} words={SERIE_COLUMN_WORDS} label={t('wiederkehrend.gear.serienColumns')} />
          <ColumnChips prefKey="retainers.columns" known={RETAINER_LIST_COLUMNS} words={MANDAT_COLUMN_WORDS} label={t('wiederkehrend.gear.mandateColumns')} />
        </>
      }
    />
  );

  const panel =
    tab === 'serien' || !canMandate ? (
      <Recurring embedded openOnly={openOnly} visibleColumns={shownColumns(serienColumns, RECURRING_LIST_COLUMNS)} />
    ) : (
      <Retainers embedded openOnly={openOnly} visibleColumns={shownColumns(mandateColumns, RETAINER_LIST_COLUMNS)} />
    );

  return (
    <section className="wiederkehrend">
      <SurfaceHeader
        title={t('wiederkehrend.title')}
        titleAside={
          showTotal !== 'off' && counts !== null && counts.monthlyMinor !== null ? (
            <span className="wiederkehrend__monthly" title={t('wiederkehrend.monthlyHint')}>
              <span className="wiederkehrend__monthlyLabel">{t('wiederkehrend.monthly')}</span>{' '}
              <b className="wiederkehrend__monthlyValue">{formatMoney(counts.monthlyMinor, counts.baseCurrency)}</b>
            </span>
          ) : undefined
        }
        actions={gear}
        help={<SurfaceHelp surface="Recurring" />}
      />

      {open > 0 && counts !== null ? (
        <button type="button" className="wiederkehrend__open" aria-pressed={openOnly} onClick={() => setOpenOnly((v) => !v)}>
          <WarnTriangleGlyph size={16} aria-hidden="true" /> <b>{t('wiederkehrend.open', { n: String(open) })}</b>{' '}
          <span className="wiederkehrend__openDetail">{t('wiederkehrend.openDetail', { serien: String(counts.openSerien), mandate: String(counts.openMandate) })}</span>
        </button>
      ) : null}

      <Tabs
        label={t('wiederkehrend.tabs')}
        activeId={tab}
        onChange={(id) => setTab(id === 'mandate' ? 'mandate' : 'serien')}
        tabs={[
          { id: 'serien', label: counts === null ? t('wiederkehrend.tab.serien') : `${t('wiederkehrend.tab.serien')} ${counts.serien}` },
          ...(canMandate
            ? [{ id: 'mandate', label: counts === null ? t('wiederkehrend.tab.mandate') : `${t('wiederkehrend.tab.mandate')} ${counts.mandate}` }]
            : []),
        ]}
      >
        {panel}
      </Tabs>
    </section>
  );
}

export default Wiederkehrend;
