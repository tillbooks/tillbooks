/**
 * assets-3 (H04 §2c, the owner's pick A of 22.12.2026): what makes the asset routes ONE page.
 *
 *  - «Anlagen» is two views of one page, Register (`/assets`) and Läufe (`/depreciation-runs`). The route IS the view,
 *    so every old link, a Pendenz and the year-close checklist land on the right one.
 *  - The gear opens «Einstellungen Anlagen»: Kategorien, Standorte and Methoden, again one route each.
 *  - Abstimmung, Wartung, the reports and the import are jobs of their own (D315: a page per job). They open from the
 *    page's «…» and lead back here.
 *
 * Each surface keeps its own verbs and states; these parts only give them one title, one switch and one way back.
 */
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { useT } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { usePref } from '../../lib/prefs';
import { useCostCenterShares } from './AssetCostCenters';
import { usePlannedPurchases } from './usePlanDesk';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Segmented } from '../../components/Segmented';
import { ErrorBanner } from '../../components/states';
import { SurfaceHeader, backState, type BackFrom } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import type { Err } from '../../lib/client';
import { StatusWarnGlyph } from '../../components/icons';
import { Tooltip } from '../../components/Tooltip';

export type AnlagenView = 'register' | 'plans' | 'runs' | 'key';
/** The address of the planned purchases inside the register, drawn as the person's `assets.plan_view` says (26.12.2026). */
export const PLAN_PARAM = 'geplant';
export const PLAN_HREF = `/assets?${PLAN_PARAM}=1`;
/** The address of the Verteilschlüssel inside the register (26.12.2026). */
export const KEY_PARAM = 'schluessel';
export const KEY_HREF = `/assets?${KEY_PARAM}=1`;
/** The table is asked for by its address, and only a company that divides assets over cost centres has it. */
export const keyAsked = (search: URLSearchParams, on: boolean): boolean => on && search.get(KEY_PARAM) !== null;
const VIEW_ROUTES: Record<AnlagenView, string> = { register: '/assets', plans: PLAN_HREF, runs: '/depreciation-runs', key: KEY_HREF };

export type AssetSetupPage = 'categories' | 'locations' | 'methods';
export const SETUP_ROUTES: Record<AssetSetupPage, string> = { categories: '/asset-categories', locations: '/asset-locations', methods: '/depreciation' };

/** The address of the run inside the register; without a period it opens on the book's own month. */
export const RUN_PARAM = 'run';
export const runHref = (period?: string): string => `/assets?${RUN_PARAM}=${period ?? 'neu'}`;

/** The views in their order: the page opens on the first one the person may read (`PAGE_TABS.assets`). */
export const ANLAGEN_VIEWS = ['register', 'runs'] as const satisfies readonly AnlagenView[];
/** What the switch says to the register: the person asked for it, so a refused register stays and is the padlock. */
const CHOSEN = { chosenView: true } as const;
export const viewWasChosen = (state: unknown): boolean => (state as { chosenView?: unknown } | null)?.chosenView === true;

/**
 * Register or Läufe, beside the page's title; and the Verteilschlüssel for a person who changes the cost centres
 * there (`assets.cost_center_view` = `key`) in a company that gives an asset several (`assets.cost_center_shares`).
 * Between Register and Läufe stand the planned purchases, by the person's own view of them (`assets.plan_view`), in a
 * company that plans them (`assets.planned_purchases`); «Im Verzeichnis» needs no view of its own.
 */
export function AnlagenSwitch({ view }: { view: AnlagenView }) {
  const t = useT();
  const navigate = useNavigate();
  const workspaceId = useWorkspaceId();
  const shares = useCostCenterShares(workspaceId);
  const [ccView] = usePref<string>('assets.cost_center_view');
  const planned = usePlannedPurchases(workspaceId);
  const [planView] = usePref<string>('assets.plan_view');
  const views: readonly AnlagenView[] = [
    'register',
    ...((planned && planView !== 'register') || view === 'plans' ? (['plans'] as const) : []),
    'runs',
    ...((shares && ccView === 'key') || view === 'key' ? (['key'] as const) : []),
  ];
  return (
    <Segmented<AnlagenView>
      label={t('assets.page.views')}
      value={view}
      onChange={(v) => navigate(VIEW_ROUTES[v], { state: CHOSEN })}
      options={views.map((v) => ({ value: v, label: v === 'plans' ? t(planView === 'year' ? 'assets.page.view.year' : 'assets.page.view.outlook') : t(`assets.page.view.${v}`) }))}
    />
  );
}

/** Kategorien, Standorte or Methoden, beside the title of «Einstellungen Anlagen». */
export function AssetSetupSwitch({ page }: { page: AssetSetupPage }) {
  const t = useT();
  const navigate = useNavigate();
  return (
    <Segmented<AssetSetupPage>
      label={t('assets.setup.title')}
      value={page}
      onChange={(p) => navigate(SETUP_ROUTES[p])}
      options={(['categories', 'locations', 'methods'] as const).map((p) => ({ value: p, label: t(`assets.setup.page.${p}`) }))}
    />
  );
}

/** The way back to «Anlagen» from every page that belongs to it. */
export function useBackToAnlagen(): BackFrom {
  const t = useT();
  return { path: '/assets', label: t('assets.page.title') };
}

/** The page's «…»: the other jobs of the area. `extra` are the view's own items, first. */
export function AnlagenMenu({ extra = [] }: { extra?: OverflowMenuItem[] }) {
  const t = useT();
  const navigate = useNavigate();
  const go = (path: string) => () => navigate(path, { state: backState('/assets', t('assets.page.title')) });
  return (
    <OverflowMenu
      label={t('assets.page.more')}
      items={[
        ...extra,
        { key: 'reconcile', label: t('assets.page.menu.reconcile'), onSelect: go('/asset-reconciliation') },
        { key: 'maintenance', label: t('assets.page.menu.maintenance'), onSelect: go('/asset-maintenance') },
        { key: 'reports', label: t('assets.page.menu.reports'), onSelect: go('/asset-reports') },
        { key: 'import', label: t('assets.page.menu.import'), onSelect: go('/asset-reports?tab=import') },
      ]}
    />
  );
}

/** A page of the area whose read was refused: its own head, so the other pages stay in reach, and the padlock. */
export function AssetsRefused({ title, aside, back, actions, error }: { title: string; aside?: ReactNode; back?: BackFrom; actions?: ReactNode; error: Err }) {
  return (
    <div className="fa">
      <SurfaceHeader title={title} help={<SurfaceHelp surface="FixedAssets" />} {...(aside === undefined ? {} : { titleAside: aside })} {...(back === undefined ? {} : { back })} {...(actions === undefined ? {} : { actions })} />
      <ErrorBanner context="read" error={error} />
    </div>
  );
}

/** «Something waits» (D315): the amber icon alone, its words on hover, on focus and for a screen reader. */
export function WaitMark({ words }: { words: string }): ReactNode {
  return (
    <Tooltip content={words}>
      <span className="fa-wait" role="img" aria-label={words} tabIndex={0}>
        <StatusWarnGlyph size={16} aria-hidden="true" />
      </span>
    </Tooltip>
  );
}
