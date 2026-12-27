/**
 * The Betrieb (Operations) surface: the read-once and operational panels that used to trail the
 * company profile on `/setup`, split off onto their own route (K-16, Option A).
 *
 * WHY THE SPLIT. `/setup` had grown into one twelve-panel scroll that mixed two rhythms: the
 * first-hour profile work a person does once when a workspace is born (name, address, currency,
 * fiscal year, the workspaces list), and the standing operational panels a person visits ON PURPOSE
 * later (the offline-trust proof, the runtime line, sync and hosting, the
 * implementation roster, diagnostics and feedback). Profil stays at `/setup`; this surface holds the
 * operational panels, in the order they read: trust and its live runtime line first, then the
 * publish/egress posture, then the cross-client roster, then the diagnostics preference. The backups are a page
 * of their own since 23.12.2026 (`/operations/backups`, surfaces/Backups).
 *
 * This is a MOVE, not a rewrite: each panel keeps its own behaviour, its A24 padlock, its help entry
 * and its no-workspace render-away. The composition mirrors the one it left on `/setup`.
 *
 * K-07 (D137): the surface wears the shared SurfaceHeader like every other routed surface. It used
 * to have no h1 at all, so it read as a document whose first heading was "Vertrauen", with no name
 * for a screen reader and no help entry point.
 */
import { Navigate, useLocation } from 'react-router-dom';

import { ApiCatalog } from './ApiCatalog';
import { Diagnostics } from './Diagnostics';
import { ImplementationRoster } from './ImplementationRoster';
import { SyncHosting } from './SyncHosting';
import { SyncSignalProvider } from './sync-signal';
import { Trust } from './Trust';
import { RuntimeLine } from '../FirstRun/RuntimeLine';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { TableGear } from '../../components/TableList';
import { useT } from '../../i18n';
import './Diagnostics.css';

export function Operations() {
  const t = useT();
  // The backups stood here under this anchor; a kept link still opens them.
  if (useLocation().hash === '#data-title') return <Navigate to="/operations/backups" replace />;
  return (
    // One column, one measure, one rhythm: the operational panels sit in a single stack, the same
    // gap and measure the profile surface uses, so the two surfaces read as siblings.
    <section className="operations-stack" aria-labelledby="operations-title">
      <SurfaceHeader
        title={t('nav.operations')}
        titleId="operations-title"
        help={<SurfaceHelp surface="Operations" />}
        actions={<TableGear />}
      />
      {/* M02: Trust and SyncHosting read the SAME sync contract; the provider lets a dial flip on
          SyncHosting refresh Trust's availability line live, without a reload (they stay decoupled). */}
      <SyncSignalProvider>
        {/* E07's Vertrauen panel: the offline proof, one click from the claim (spec §6, D89). It
            renders itself away with no workspace, exactly as Diagnostics does. */}
        <Trust />
        {/* M00 runtime line: mode + scheduler + last tick, read from delivery_status. Pre-workspace by
            design, so unlike Trust it stays visible before a ledger exists (spec §6, surface 2). */}
        <RuntimeLine />
        {/* M02 Sync & hosting: the publish dial and the delivery/egress posture (spec §6). It reads as
            a sibling of Trust/RuntimeLine above, and its exit box links the page Sicherungen. Renders away with no workspace, like Trust. */}
        <SyncHosting />
      </SyncSignalProvider>
      {/* G20 US-G20.4: the cross-client implementation roster, the Datenübernahme home. One row per
          mandate, composed over A23 client-side, metadata only. Renders away with no projects. */}
      <ImplementationRoster />
      <Diagnostics />
      <ApiCatalog />
    </section>
  );
}
