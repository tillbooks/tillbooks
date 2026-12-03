/**
 * UI pass 25.11.2026, area 7 (Kreditoren und Zahlungen, the owner's pick A "Liste mit Zeile"): the Kreditoren routes
 * read as ONE area, the way the Einkauf strip does (D236, `EinkaufNav`). Four links at the top of each page:
 * Rechnungen (`/bills`), Belegeingang (`/capture-inbox`), Zahlungen (`/creditor-payments`) and Gutschriften und
 * Anzahlungen (`/bills?tab=credits`). The current one is marked (`aria-current="page"`).
 *
 * A `<nav>` of links, not the shared `Tabs`: each entry is its own route (K-11). It reuses the Einkauf strip's
 * classes, so both areas look the same. Outside a router it renders nothing, so a surface test sees the surface alone.
 */
import type { ComponentType } from 'react';
import { Link, useInRouterContext, useLocation } from 'react-router-dom';

import { useT } from '../i18n';
import './EinkaufNav.css';

type TabId = 'bills' | 'capture' | 'payments' | 'credits';

export const KREDITOREN_TABS: readonly { id: TabId; to: string; labelKey: string }[] = [
  { id: 'bills', to: '/bills', labelKey: 'kreditorenNav.bills' },
  { id: 'capture', to: '/capture-inbox', labelKey: 'kreditorenNav.capture' },
  { id: 'payments', to: '/creditor-payments', labelKey: 'kreditorenNav.payments' },
  { id: 'credits', to: '/bills?tab=credits', labelKey: 'kreditorenNav.credits' },
];

/** Which tab a location belongs to. The credit notes and the Anzahlungen are one view of `/bills`. */
export function activeKreditorenTab(pathname: string, search: string): TabId | null {
  if (pathname.startsWith('/capture-inbox')) return 'capture';
  if (pathname.startsWith('/creditor-payments')) return 'payments';
  if (!pathname.startsWith('/bills')) return null;
  const tab = new URLSearchParams(search).get('tab');
  return tab === 'credits' || tab === 'prepayments' ? 'credits' : 'bills';
}

function KreditorenNavStrip() {
  const t = useT();
  const { pathname, search } = useLocation();
  const active = activeKreditorenTab(pathname, search);
  return (
    <nav className="einkauf-nav" aria-label={t('kreditorenNav.label')}>
      <ul className="einkauf-nav-list">
        {KREDITOREN_TABS.map((tab) => (
          <li key={tab.id}>
            <Link
              to={tab.to}
              className={tab.id === active ? 'einkauf-nav-tab einkauf-nav-tab--active' : 'einkauf-nav-tab'}
              aria-current={tab.id === active ? 'page' : undefined}
            >
              {t(tab.labelKey)}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The strip, or nothing outside a router (a surface rendered on its own). */
export function KreditorenNav() {
  return useInRouterContext() ? <KreditorenNavStrip /> : null;
}

/** A surface with the Kreditoren strip on top: the one-line mount of each route entry. */
export function withKreditorenNav<P extends object>(Surface: ComponentType<P>): ComponentType<P> {
  function WithKreditorenNav(props: P) {
    return (
      <>
        <KreditorenNav />
        <Surface {...props} />
      </>
    );
  }
  WithKreditorenNav.displayName = `WithKreditorenNav(${Surface.displayName ?? Surface.name ?? 'Surface'})`;
  return WithKreditorenNav;
}
