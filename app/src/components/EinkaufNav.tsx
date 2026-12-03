/**
 * D236 Einkauf (slice C2, ek-list-nav, US-D02.73): the Einkauf routes read as ONE area. A strip of route links at
 * the top of every Einkauf surface, the current one marked (`aria-current="page"`), styled like the shared `Tabs`
 * strip (the tinted pill, one hairline under it) but a `<nav>` of links, because each entry is its own route and
 * not a view of one record (K-11: `Tabs` switches views of ONE surface).
 *
 * Mounted by each surface's route entry (`index.tsx`) through `withEinkaufNav`, one line per surface, so the
 * surfaces themselves stay untouched. The strip shows only when the workspace setting `purchasing.area_tabs` reads
 * `true` (its default): until the read answers, and outside a router, it renders nothing, so a surface never
 * jumps and a surface test that does not answer the setting sees the surface alone.
 *
 * A route another builder adds to the area (the supplier returns, A55) joins with one row in `EINKAUF_TABS`.
 *
 * D236 slice E (US-D02.73, `purchasing.order_tabs`): a PERSON may choose which tabs show, from the strip's own gear.
 * Until they choose (the pref's default `{}`), the workspace setting decides: every tab, or none. Once chosen
 * (`{ tabs: [...] }`), the person's list decides, in the route order, even against the workspace default; an empty
 * list hides the strip for them. "Zurück auf Standard" in the gear hands the choice back to the workspace.
 */
import { useEffect, useState, type ComponentType } from 'react';
import { NavLink, useInRouterContext } from 'react-router-dom';

import { useClient } from '../lib/client-context';
import { isErr } from '../lib/client';
import { useWorkspaceId } from '../app/workspace';
import { useT } from '../i18n';
import { usePref } from '../lib/prefs';
import { PageViewMenu } from './PageViewMenu';
import { ChipToggles } from './PrefChips';
import { EINKAUF_TAB_IDS } from '../../../src/core/customization/prefDefs/purchasing.js';
import './EinkaufNav.css';

/** The Einkauf routes, in the order of the purchasing menu group. The labels are the menu's own words. */
export const EINKAUF_TABS: readonly { path: string; labelKey: string }[] = [
  { path: '/requisitions', labelKey: 'nav.requisitions' },
  { path: '/purchasing', labelKey: 'nav.purchasing' },
  { path: '/po-versions', labelKey: 'nav.poVersions' },
  { path: '/goods-receipts', labelKey: 'nav.goodsReceipts' },
  { path: '/supplier-returns', labelKey: 'nav.supplierReturns' },
  { path: '/landed-costs', labelKey: 'nav.landedCosts' },
  { path: '/three-way-match', labelKey: 'nav.threeWayMatch' },
  { path: '/procurement-analytics', labelKey: 'nav.procurementAnalytics' },
];

export const AREA_TABS_KEY = 'purchasing.area_tabs';
export const ORDER_TABS_KEY = 'purchasing.order_tabs';

/** A tab's id in `purchasing.order_tabs`: its route without the slash (`EINKAUF_TAB_IDS`). */
const tabId = (path: string) => path.slice(1);

/**
 * The person's chosen tab ids, or null while they follow the workspace. Only `{ tabs: string[] }` is a choice; the
 * known ids are kept, anything else reads as no choice.
 */
export function personalTabs(stored: unknown): string[] | null {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const tabs = (stored as { tabs?: unknown }).tabs;
  if (!Array.isArray(tabs)) return null;
  return tabs.filter((x): x is string => typeof x === 'string' && EINKAUF_TAB_IDS.includes(x));
}

/** The tabs the strip shows: the person's choice when there is one, else every tab while the workspace says on. */
export function shownTabs(stored: unknown, workspaceOn: boolean): readonly { path: string; labelKey: string }[] {
  const mine = personalTabs(stored);
  if (mine === null) return workspaceOn ? EINKAUF_TABS : [];
  return EINKAUF_TABS.filter((tab) => mine.includes(tabId(tab.path)));
}

/** Whether the strip shows: `true` only once `settings_get` answered `true` for THIS key. */
function useAreaTabs(): boolean {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: AREA_TABS_KEY }).then(
      ({ body }) => {
        const setting = !isErr(body) && body !== null && typeof body === 'object' ? (body as { setting?: { key?: unknown; value?: unknown } }).setting : undefined;
        if (live) setOn(setting?.key === AREA_TABS_KEY && setting.value === true);
      },
      () => {
        if (live) setOn(false);
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return on;
}

/** The strip's gear: one chip per route, turned on shows its tab. The first choice starts from what shows now. */
function TabChips({ shown }: { shown: readonly { path: string }[] }) {
  const t = useT();
  const [, setStored] = usePref<{ tabs?: string[] }>(ORDER_TABS_KEY);
  const on = shown.map((tab) => tabId(tab.path));
  return (
    <ChipToggles
      prefKey={ORDER_TABS_KEY}
      label={t('einkaufNav.tabs')}
      options={EINKAUF_TABS.map((tab) => ({ value: tabId(tab.path), label: t(tab.labelKey) }))}
      on={on}
      onChange={(next) => void setStored({ tabs: next })}
    />
  );
}

function EinkaufNavStrip() {
  const t = useT();
  const on = useAreaTabs();
  const [stored] = usePref<{ tabs?: string[] }>(ORDER_TABS_KEY);
  const tabs = shownTabs(stored, on);
  if (tabs.length === 0) return null;
  return (
    <nav className="einkauf-nav" aria-label={t('einkaufNav.label')}>
      <ul className="einkauf-nav-list">
        {tabs.map((tab) => (
          <li key={tab.path}>
            <NavLink to={tab.path} className={({ isActive }) => (isActive ? 'einkauf-nav-tab einkauf-nav-tab--active' : 'einkauf-nav-tab')}>
              {t(tab.labelKey)}
            </NavLink>
          </li>
        ))}
      </ul>
      <PageViewMenu keys={[ORDER_TABS_KEY]} allHref="/my-settings?area=purchasing" icon="customize" name={t('einkaufNav.customize')} lead={<TabChips shown={tabs} />} />
    </nav>
  );
}

/** The strip, or nothing outside a router (a surface rendered on its own). */
export function EinkaufNav() {
  return useInRouterContext() ? <EinkaufNavStrip /> : null;
}

/** A surface with the Einkauf strip on top: the one-line mount of each route entry. */
export function withEinkaufNav<P extends object>(Surface: ComponentType<P>): ComponentType<P> {
  function WithEinkaufNav(props: P) {
    return (
      <>
        <EinkaufNav />
        <Surface {...props} />
      </>
    );
  }
  WithEinkaufNav.displayName = `WithEinkaufNav(${Surface.displayName ?? Surface.name ?? 'Surface'})`;
  return WithEinkaufNav;
}
