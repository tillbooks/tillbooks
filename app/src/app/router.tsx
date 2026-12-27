/**
 * The Studio router.
 *
 * One layout route (the Shell) wraps one route per surface. `/` redirects to the first rail surface.
 * The route table is derived from the ROUTE_REGISTRY (the route projection of the surface catalog),
 * NOT from the rail tree: the router never reads NAV_TREE, so the rail can be reordered, collapsed or
 * favourited without touching routing. The registry and the tree are kept in sync by
 * `nav-shape.test.ts`. A built surface has its real component in SURFACES; the rest fall back to the
 * Placeholder until they land (each surface is wired here as a one-line entry when the orchestrator
 * cherry-picks it).
 */
import { createBrowserRouter, Navigate, useLocation, type RouteObject } from 'react-router-dom';
import type { ReactElement } from 'react';

import { RouteCrash } from './ErrorBoundary';
import { Shell } from './Shell';
import { WARNING_PAGE_PATH } from '../components/WarningLine';
import { WarningPage } from '../surfaces/Warning/WarningPage';
import { VERSION_SETTINGS_PATH, VersionSettings } from '../surfaces/Settings/VersionSettings';
import { Placeholder } from './Placeholder';
import { AREA_ROUTE, NAV_ITEMS, ROUTE_REGISTRY } from './nav';
import { NotFound } from './NotFound';
import { WorkspaceRoute, WorkspaceSurfaceRoute } from './workspace';
import { installMotionNavigation } from '../lib/motion';
import { PageGate } from '../lib/PageGate';

import Setup from '../surfaces/Setup';
import Settings from '../surfaces/Settings/Settings';
import MySettings from '../surfaces/MySettings';
import Operations from '../surfaces/Operations';
import Backups from '../surfaces/Backups';
import Members from '../surfaces/Members';
import Customization from '../surfaces/Customization';
import Forms from '../surfaces/Forms';
import Configuration from '../surfaces/Configuration';
import Automations from '../surfaces/Automations';
import Extensions from '../surfaces/Extensions';
import Accounts from '../surfaces/Accounts';
import Journal from '../surfaces/Journal';
import Contacts from '../surfaces/Contacts';
import Items from '../surfaces/Items';
import Prices from '../surfaces/Prices';
import Files from '../surfaces/Files';
import Closing from '../surfaces/Closing';
import { closingAddress } from '../surfaces/Closing/oldAddresses';
import VatSettings from '../surfaces/VatSettings';
import Documents from '../surfaces/Documents';
import Payments from '../surfaces/Payments';
import OpenItems from '../surfaces/OpenItems';
import Dunning from '../surfaces/Dunning';
import Bills from '../surfaces/Bills';
import CaptureInbox from '../surfaces/Capture';
import BankAccounts from '../surfaces/BankAccounts';
import Umsatz from '../surfaces/Umsatz';
import CreditorPayments from '../surfaces/CreditorPayments';
import Bank from '../surfaces/Bank';
import Reports from '../surfaces/Reports';
import VatReturn from '../surfaces/VatReturn';
import Fx from '../surfaces/Fx';
import Recurring from '../surfaces/Recurring';
import Migration from '../surfaces/Migration';
import OpeningBalance from '../surfaces/OpeningBalance';
import Environments from '../surfaces/Environments';
import Projects from '../surfaces/Projects';
import Time from '../surfaces/Time';
import Inventory from '../surfaces/Inventory';
import Tasks from '../surfaces/Tasks';
import Attention from '../surfaces/Attention';
import Einrichten from '../surfaces/Einrichten';
import Correspondence from '../surfaces/Correspondence';
import WritingStyle from '../surfaces/WritingStyle';
import Hausbuch from '../surfaces/Hausbuch';
import Kasse from '../surfaces/Kasse/Kasse';
import Insights from '../surfaces/Insights/Insights';
import ContactTemplates from '../surfaces/ContactTemplates';
import DocumentTemplates from '../surfaces/DocumentTemplates';
import Dispatch from '../surfaces/Dispatch';
import Quotes from '../surfaces/Quotes';
import SalesOrders from '../surfaces/SalesOrders';
import Einkauf from '../surfaces/Einkauf';
import Hr from '../surfaces/Hr';
import Uebersicht from '../surfaces/Uebersicht';
import Onboarding from '../surfaces/Onboarding';
import FirstRun from '../surfaces/FirstRun';
import Search from '../surfaces/Search';
import AssetCategories from '../surfaces/FixedAssets';
import AssetRegister from '../surfaces/FixedAssets/AssetRegister';
import Agent from '../surfaces/Agent';
import PurchaseVersions from '../surfaces/PurchaseVersions';
import Warehouses from '../surfaces/Warehouses';
import AssetDepreciation from '../surfaces/FixedAssets/AssetDepreciation';
import AssetLocations from '../surfaces/FixedAssets/AssetLocations';
import AssetDepreciationRuns from '../surfaces/FixedAssets/AssetDepreciationRuns';
import AssetReconciliation from '../surfaces/FixedAssets/AssetReconciliation';
import AssetMaintenance from '../surfaces/FixedAssets/AssetMaintenance';
import AssetReports from '../surfaces/FixedAssets/AssetReports';
import LotSerial from '../surfaces/LotSerial';
import InventoryMovements from '../surfaces/InventoryMovements';
// D236 Einkauf (A55 supplier returns)
import SupplierReturns from '../surfaces/SupplierReturns';
import ProcurementAnalytics from '../surfaces/ProcurementAnalytics';
import InventoryValuation from '../surfaces/InventoryValuation';
import ValuationRuns from '../surfaces/ValuationRuns';
import CycleCounts from '../surfaces/CycleCounts';
import StockRepeats from '../surfaces/StockRepeats';
import Containers from '../surfaces/Containers';
import Adjustments from '../surfaces/Adjustments';
import ReasonCodes from '../surfaces/ReasonCodes';
import InventoryAlerts from '../surfaces/InventoryAlerts';
import Review from '../surfaces/Review/Review';
import Drop from '../surfaces/Drop';
import Export from '../surfaces/Review/Export';
import GroupOverview from '../surfaces/GroupOverview';
import Konzern from '../surfaces/Konzern';
import KonzernSettings from '../surfaces/Konzern/KonzernSettings';

/** Built surfaces, keyed by their route path. Unlisted paths render the Placeholder. */
const SURFACES: Record<string, ReactElement> = {
  '/overview': <Uebersicht />,
  // D303: the Insights board.
  '/insights': <Insights />,
  '/search': <Search />,
  '/agent': <Agent />,
  '/setup': <Setup />,
  // D202: the Einstellungen; `/settings/<area>` resolves inside the surface (splat below).
  '/settings': <Settings />,
  '/operations': <Operations />,
  '/members': <Members />,
  // A46 K2: Verwaltung › Gruppe and Einstellungen › Gruppe, off the rail (a book outside a group has no Konzern menu).
  '/konzern': <Konzern />,
  '/konzern-einstellungen': <KonzernSettings />,
  '/customization': <Customization />,
  '/forms': <Forms />,
  '/configuration': <Configuration />,
  '/automations': <Automations />,
  '/extensions': <Extensions />,
  '/accounts': <Accounts />,
  '/journal': <Journal />,
  '/abschluss': <Closing />,
  '/vat': <VatSettings />,
  '/mwst': <VatReturn />,
  '/wechselkurse': <Fx />,
  '/contacts': <Contacts />,
  '/items': <Items />,
  '/prices': <Prices />,
  '/files': <Files />,
  '/documents': <Documents />,
  '/payments': <Payments />,
  '/open-items': <OpenItems />,
  '/dunning': <Dunning />,
  '/bills': <Bills />,
  '/capture-inbox': <CaptureInbox />,
  '/bank-accounts': <BankAccounts />,
  '/umsatz': <Umsatz />,
  '/creditor-payments': <CreditorPayments />,
  '/bank': <Bank />,
  // D243 cluster R: the Kasse.
  '/kasse': <Kasse />,
  '/reports': <Reports />,
  '/recurring': <Recurring />,
  '/containers': <Containers />,
  '/migration': <Migration />,
  '/opening-balance': <OpeningBalance />,
  '/environments': <Environments />,
  '/onboarding': <Onboarding />,
  '/first-run': <FirstRun />,
  '/projects': <Projects />,
  '/time': <Time />,
  '/personal': <Hr />,
  '/inventory': <Inventory />,
  '/tasks': <Tasks />,
  '/attention': <Attention />,
  '/einrichten': <Einrichten />,
  '/correspondence': <Correspondence />,
  '/writing-style': <WritingStyle />,
  // D178 point 7: the person's own preferences (G00 spec §10).
  // D216 E3: one shell for both settings pages; Meine Einstellungen is the Einstellungen rail's first entry.
  '/my-settings': <MySettings />,
  // N00: the house notes (Einstellungen > Hausbuch).
  '/hausbuch': <Hausbuch />,
  '/document-templates': <DocumentTemplates />,
  '/contact-templates': <ContactTemplates />,
  '/dispatch': <Dispatch />,
  // D235 layout A: Pipeline and Prognose are tabs of the Aufträge page; their routes stay and open that tab.
  '/deals': <SalesOrders tab="pipeline" />,
  '/forecast': <SalesOrders tab="forecast" />,
  '/quotes': <Quotes />,
  '/sales-orders': <SalesOrders />,
  // UI pass 25.11.2026 (Einkauf pick A): one page, five tabs; each tab's old route opens that tab.
  '/purchasing': <Einkauf />,
  '/asset-categories': <AssetCategories />,
  '/assets': <AssetRegister />,
  '/requisitions': <Einkauf tab="req" />,
  '/po-versions': <PurchaseVersions />,
  '/warehouses': <Warehouses />,
  '/depreciation': <AssetDepreciation />,
  '/asset-locations': <AssetLocations />,
  '/depreciation-runs': <AssetDepreciationRuns />,
  '/asset-reconciliation': <AssetReconciliation />,
  '/asset-maintenance': <AssetMaintenance />,
  '/asset-reports': <AssetReports />,
  '/lot-serial-tracking': <LotSerial />,
  '/inventory-movements': <InventoryMovements />,
  '/goods-receipts': <Einkauf tab="gr" />,
  '/landed-costs': <Einkauf tab="lc" />,
  '/supplier-returns': <SupplierReturns />,
  '/three-way-match': <Einkauf tab="match" />,
  '/procurement-analytics': <ProcurementAnalytics />,
  '/inventory-valuation': <InventoryValuation />,
  '/inventory-valuation-runs': <ValuationRuns />,
  '/stock-repeats': <StockRepeats />,
  '/cycle-counts': <CycleCounts />,
  '/inventory-adjustments': <Adjustments />,
  '/inventory-reason-codes': <ReasonCodes />,
  '/inventory-alerts': <InventoryAlerts />,
  '/review': <Review />,
  '/export': <Export />,
  // D201: the area overview, one page of tiles per menu group and nested parent. Not a catalog
  // surface (a group is no tree destination), so it is mounted beside the registry routes below.
  '/area/:groupId': <GroupOverview />,
};

/**
 * Paths that moved, kept alive as redirects so a bookmark, a shared link and the engine's own deep
 * links (G15's attention rows, G22's checklist items name `/reconciliation`) still land on the
 * surface that took over. Each maps its old query parameters onto the new surface's.
 */
const REDIRECTS: Record<string, { to: string; params: Record<string, string> } | ((old: URLSearchParams) => string)> = {
  // A2: the bank inbox replaced the Abgleich screen. An attention row's `creditId` selects the line
  // that carries that A21 credit.
  '/reconciliation': { to: '/bank', params: { creditId: 'credit' } },
  // G22 §11: Perioden, Checklisten and Fremdwährung became one page; a month, a run or a day in the old address finds its place.
  '/periods': closingAddress.periods,
  '/checklisten': closingAddress.checklists,
  '/fx': closingAddress.fx,
  // F01: the own reports stand on the shelf of Berichte.
  '/report-builder': { to: '/reports', params: {} },
  // assets-3: Anlagen is one page, so its area overview is the page itself.
  '/area/anlagen-group': { to: '/assets', params: {} },
};

function LegacyRedirect({ from }: { from: string }) {
  const location = useLocation();
  const rule = REDIRECTS[from];
  if (rule === undefined) return <Navigate to="/" replace />;
  const old = new URLSearchParams(location.search);
  if (typeof rule === 'function') return <Navigate to={rule(old)} replace />;
  const next = new URLSearchParams();
  for (const [oldName, newName] of Object.entries(rule.params)) {
    const value = old.get(oldName);
    if (value !== null) next.set(newName, value);
  }
  const search = next.toString();
  return <Navigate to={search === '' ? rule.to : `${rule.to}?${search}`} replace />;
}

/**
 * The paths that resolve to a REAL built surface (not the Placeholder). Exported so G15's
 * `Attention.routes.test.tsx` can prove every attention provider's deep link opens a built surface,
 * which is the app-side half of the engine's registration guard (design story 2.3): a hub row can
 * never reach a Placeholder. A redirect counts: it lands on a built surface.
 */
export const BUILT_SURFACE_PATHS: readonly string[] = [...Object.keys(SURFACES), ...Object.keys(REDIRECTS)];

const surfaceRoutes: RouteObject[] = ROUTE_REGISTRY.map((entry) => ({
  // The path is stored with a leading slash in the registry; the child route wants it relative.
  // Documents owns a nested route tree (list / new / :id), so it mounts with a splat and resolves
  // its own sub-routes internally. Payments does the same for `/payments/new`, the P21 handover.
  // D186, D204: `/overview/kennzahlen` opens the Übersicht with its card sheet. D228 point 8: `/items/:itemId` is the item page.
  path: ['/documents', '/quotes', '/payments', '/overview', '/settings', '/items'].includes(entry.path)
    ? `${entry.path.replace(/^\//, '')}/*`
    : entry.path.replace(/^\//, ''),
  // Never keyed by the page: two addresses of one surface (Pipeline, Prognose) keep it mounted between them.
  element: <PageGate navId={entry.navId}>{SURFACES[entry.path] ?? <Placeholder titleKey={entry.labelKey} />}</PageGate>,
  // Per surface, so a crash keeps the rail and the user can navigate away from the broken screen
  // instead of losing the whole application to it.
  errorElement: <RouteCrash />,
}));

export const routes: RouteObject[] = [
  // D12: `/w/:workspaceId` is the linkable, bookmarkable way into one set of books. It selects the
  // workspace and redirects into the app, so it sits OUTSIDE the Shell (it renders no chrome of its
  // own). Reloading a surface path restores the workspace from localStorage instead.
  { path: '/w/:workspaceId', element: <WorkspaceRoute />, errorElement: <RouteCrash /> },
  // K-10: a shared per-workspace deep link (`/w/ws_1/payments`) adopts the workspace and redirects
  // to the surface, so a colleague's link opens the right screen in the right books. Without this
  // splat the shape had no match and the router 404 raised into RouteCrash.
  { path: '/w/:workspaceId/*', element: <WorkspaceSurfaceRoute />, errorElement: <RouteCrash /> },
  // N02 (D183): the drop page a one-time link opens (`files_drop_link`). Outside the Shell, like `/w/:id`:
  // the person came from a chat to drop ONE receipt onto ONE booking, so it renders no rail. Its calls
  // run through the Studio-key-seated drop face, never through an MCP tool.
  { path: '/drop/:token', element: <Drop />, errorElement: <RouteCrash /> },
  {
    path: '/',
    element: <Shell />,
    // The Shell itself throwing takes the rail with it, so this one renders bare. It is the last
    // stop inside the router; the class boundary in main.tsx catches anything outside it.
    errorElement: <RouteCrash />,
    children: [
      { index: true, element: <Navigate to={NAV_ITEMS[0].path} replace /> },
      ...surfaceRoutes,
      // The backups are a page of the Einstellungen beside `/operations`, found through `src/core/settings/areas.ts`.
      // O01 §2d: the warning on a page of its own (`releases.warning_click` = `page`). No menu entry: the line leads to it.
      { path: WARNING_PAGE_PATH.replace(/^\//, ''), element: <WarningPage />, errorElement: <RouteCrash /> },
      // Einstellungen › Versionen (the pick of 26.12.2026): its own screen, three rows. The version window's gear leads to it.
      { path: VERSION_SETTINGS_PATH.replace(/^\//, ''), element: <PageGate navId="/settings"><VersionSettings /></PageGate>, errorElement: <RouteCrash /> },
      { path: 'operations/backups', element: <PageGate navId="operations-backups"><Backups /></PageGate>, errorElement: <RouteCrash /> },
      { path: AREA_ROUTE.replace(/^\//, ''), element: <PageGate navId={AREA_ROUTE}>{SURFACES[AREA_ROUTE]}</PageGate>, errorElement: <RouteCrash /> },
      ...Object.keys(REDIRECTS).map((from) => ({ path: from.replace(/^\//, ''), element: <LegacyRedirect from={from} />, errorElement: <RouteCrash /> })),
      // K-10, US-G16.9: an address the router does not know is a detour in plain words, never the
      // crash screen. RouteCrash stays what it is, the panel for a route that THREW.
      { path: '*', element: <NotFound />, errorElement: <RouteCrash /> },
    ],
  },
];

export const router = createBrowserRouter(routes);

// The Navigate moment (D122 D-I), wired ONCE: every move between two rail surfaces swaps with
// flushSync and then enters the new surface live (200 ms from 8 px on the travel side); the
// registry order decides forward from back. A same-surface move, a redirect and a path outside
// the rail run bare. No view transition: measured to hold and drop the pointer (see motion.ts).
installMotionNavigation(
  router,
  ROUTE_REGISTRY.map((entry) => entry.path),
);
