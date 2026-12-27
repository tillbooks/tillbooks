/**
 * E02, Personal (`/personal`): the HR-lite loops Mitarbeitende, Abwesenheiten, Spesen, and A34's Lohn. It is a route
 * of its own (spec §6) because no existing financial surface may host revDSG-gated personal data, and the
 * access-gating (masked AHV, self-scoped lists, the four-eyes approve) needs a single owned surface.
 *
 * THE LAYOUT IS THE PERSON'S (`spesen.page_layout`, D172; the owner's pick of 25.11.2026,
 * `docs/planning/artifacts/ui-pass-2511/areas/spesen.js`):
 *  - `tabs` (A «Reiter mit Zeile», the default): the four loops as tabs with their counts; the head carries the
 *    download (Spesen), the gear and the `+` of the open tab. Each tab owns its reads and writes and mounts only
 *    while it is the active one, so a tab nobody opened asks the engine nothing.
 *  - `person` (C «Pro Person»): the people on the left with what they are owed and what is open, the chosen person
 *    on the right with their Spesen, Abwesenheiten and Stammdaten (`PersonView`).
 * The gear (`PageViewMenu`, D220) shows «Seite zeigen als», the line columns and the line VAT. The whole surface is
 * keyed by the workspace: a switch resets every selection, draft and dialog (D153).
 *
 * THE PERMISSION GATES HERE ARE A CONVENIENCE, NOT THE ENFORCEMENT (the standing Studio rule):
 * `whoami` is the one source, it fails open, and the engine is the real gate. AHV masking, the
 * self-scoping list filter and the four-eyes refusals all live in the engine; this surface only
 * pre-hides the affordances an actor is about to be refused, and renders the engine's own rejection
 * code when a write is refused anyway. Status is always glyph AND label, never colour alone (WCAG 2.2).
 */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useCan } from '../../lib/capabilities';
import { useLandingTab } from '../../lib/page-access';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import type { Hint } from '../../components/HintsChip';
import { Tabs, type TabItem } from '../../components/Tabs';
import { IconButton } from '../../components/IconButton';
import { PageViewMenu } from '../../components/PageViewMenu';
import { VOCABULARY } from '../../components/icons';
import { NoWorkspaceState } from '../../components/states';
import { PAYROLL_VIEWS, PayrollPage, PayrollTools, type PayrollPageHandle, type PayrollView } from './PayrollPage';
import { EmployeesTab } from './EmployeesTab';
import { AbsencesTab } from './AbsencesTab';
import { ClaimsTab } from './ClaimsTab';
import { PersonView } from './PersonView';
import { payrollModeOf } from './payrollMode';
import { useSettingsCatalog } from '../../lib/settings-index';
import { usePersonalSummary, type PersonalSummary } from './summary';
import type { HrCommand } from './model';
import './Hr.css';

type Tab = 'employees' | 'absences' | 'claims' | 'lohn';
const TABS: readonly Tab[] = ['employees', 'absences', 'claims', 'lohn'];
const AddGlyph = VOCABULARY.add.glyph;

/** The person view keys the page gear shows, «Seite zeigen als» first. */
export const SPESEN_VIEW_KEYS = ['spesen.page_layout', 'spesen.columns', 'spesen.line_vat'] as const;

export function Hr() {
  const workspaceId = useWorkspaceId();
  const t = useT();
  if (workspaceId === null) return <NoWorkspaceState body={t('hr.noWorkspace')} />;
  return <HrSurface key={workspaceId} />;
}

/** What is still owed, as the page shows it at the end of the Spesen tools (A) or beside the title (C). */
export function OwedTotal({ summary }: { summary: PersonalSummary | null }) {
  const t = useT();
  if (summary === null || summary.owedTotal === null || summary.currency === '') return null;
  return (
    <span className="hr-owed">
      <span className="hr-mute">{summary.payableAccount !== null ? t('spesen.owed.onAccount', { account: summary.payableAccount }) : t('spesen.owed.label')}</span>{' '}
      <b className="t-num">{formatMoney(summary.owedTotal, summary.currency)}</b>
    </span>
  );
}

function HrSurface() {
  const t = useT();
  // D282 point 2: `payroll.mode = off` hides the Lohn page; nothing booked changes.
  const { catalog } = useSettingsCatalog(useWorkspaceId());
  const lohnShown = payrollModeOf(catalog) !== 'off';
  const canSubmit = useCan('spesen.submit');
  const canApprove = useCan('spesen.approve');
  const canManage = useCan('hr.manage');
  const [layout] = usePref<string>('spesen.page_layout');
  // `?tab=claims` opens the page on that tab (the year's refusal leads to the claims that still wait).
  const [params] = useSearchParams();
  const [chosenTab, setTab] = useState<Tab | null>(TABS.find((id) => id === params.get('tab')) ?? null);
  const shownTabs = lohnShown ? TABS : TABS.filter((id) => id !== 'lohn');
  const tab = useLandingTab('personal', shownTabs, chosenTab !== null && shownTabs.includes(chosenTab) ? chosenTab : null);
  const [command, setCommand] = useState<HrCommand | null>(null);
  const [tick, setTick] = useState(0);
  const summary = usePersonalSummary(tick);
  const bump = useCallback(() => setTick((n) => n + 1), []);
  const done = useCallback(() => setCommand(null), []);
  const press = (kind: HrCommand['kind']) => setCommand((cur) => ({ kind, n: (cur?.n ?? 0) + 1 }));
  const byPerson = layout === 'person';

  // The Lohn page (owner pick 25.11.2026): its own tabs, and its head tools in this header while it is open.
  const [chosenView, setLohnView] = useState<PayrollView | null>(null);
  const lohnView = useLandingTab('personal.lohn', PAYROLL_VIEWS, chosenView);
  const lohnRef = useRef<PayrollPageHandle | null>(null);

  function panel(id: Tab): ReactNode {
    if (tab !== id) return null;
    if (id === 'employees') return <EmployeesTab command={command} onCommandDone={done} onChanged={bump} />;
    if (id === 'absences') return <AbsencesTab command={command} onCommandDone={done} onChanged={bump} />;
    if (id === 'claims') return <ClaimsTab command={command} onCommandDone={done} onChanged={bump} aside={<OwedTotal summary={summary} />} />;
    return <PayrollPage ref={lohnRef} view={lohnView} onView={setLohnView} onPeople={() => setTab('employees')} />;
  }

  // D187 (Hinweise A): the read-only notice folds into the header chip, only while it holds.
  const hints: Hint[] =
    (byPerson || tab === 'claims') && !canSubmit && !canApprove ? [{ key: 'readonly', title: t('hr.hintTitle.readonly'), body: t('hr.claim.readonly') }] : [];

  const count = (id: Tab): number | null => {
    if (summary === null) return null;
    if (id === 'employees') return summary.employees?.filter((e) => !e.archived).length ?? null;
    if (id === 'absences') return summary.absences?.filter((a) => a.status !== 'cancelled').length ?? null;
    if (id === 'claims') return summary.claims?.length ?? null;
    return null;
  };
  const tabs: TabItem[] = shownTabs.map((id) => {
    const n = count(id);
    return { id, label: n === null ? t(`hr.tab.${id}`) : `${t(`hr.tab.${id}`)} ${n}`, panel: panel(id) };
  });

  // The `+` of the open tab (A) or a new claim (C): secondary, never brass (it books nothing).
  const addKey = byPerson || tab === 'claims' ? (canSubmit ? 'claims' : null) : tab === 'employees' ? (canManage ? 'employees' : null) : tab === 'absences' ? (canManage ? 'absences' : null) : null;
  const actions = (
    <>
      {!byPerson && tab === 'claims' && <IconButton icon="download" name={t('spesen.action.export')} context={t('hr.tab.claims')} onClick={() => press('export')} />}
      <PageViewMenu keys={SPESEN_VIEW_KEYS} allHref="/my-settings?area=spesen" />
      {addKey !== null && (
        <button type="button" className="btn btn--secondary" onClick={() => press('add')}>
          <AddGlyph size={16} />
          {t(`hr.add.${addKey}`)}
        </button>
      )}
    </>
  );

  return (
    <section className="hr" aria-labelledby="hr-title">
      <SurfaceHeader
        title={t('hr.route.title')}
        titleId="hr-title"
        help={<SurfaceHelp surface={!byPerson && tab === 'lohn' ? 'Payroll' : 'Hr'} />}
        hints={hints}
        actions={!byPerson && tab === 'lohn' ? <PayrollTools page={() => lohnRef.current} /> : actions}
        {...(byPerson ? { titleAside: <OwedTotal summary={summary} /> } : {})}
      />
      {byPerson ? (
        <PersonView summary={summary} command={command} onCommandDone={done} onChanged={bump} />
      ) : (
        <Tabs tabs={tabs} activeId={tab} onChange={(id) => setTab(id as Tab)} label={t('hr.route.title')} />
      )}
    </section>
  );
}

export default Hr;
