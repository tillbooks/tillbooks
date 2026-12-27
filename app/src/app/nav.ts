/**
 * The Studio navigation model, split into TWO concerns so personalization becomes possible.
 *
 * WHY THE SPLIT (D118, modernisation phase 1). Until now one structure (`NAV_GROUPS`) drove BOTH the
 * rail (its grouping, ordering, labels, glyphs) AND the router's route table (slug to surface). A
 * user could not reorder, collapse, favourite or rename a rail row without corrupting routing,
 * because the two were the same object. So the model is now three pieces:
 *
 *   1. SURFACE_CATALOG: the single source of truth for WHICH surfaces exist. One terse record per
 *      routable surface (`navId`, `path`, `labelKey`, `icon`). This is what the route registry is a
 *      projection of, and what the tree references by `navId`.
 *   2. NAV_TREE: the rail projection. Groups, parents and leaves, arranged and nested, each leaf a
 *      reference to a catalog surface BY `navId` (never by path), each node carrying a stable
 *      `navId`. This is the structure a later agent layers per-user overrides onto (collapse state,
 *      favourite pins, aliases, reorder) WITHOUT ever touching routing, because the router does not
 *      read it.
 *   3. ROUTE_REGISTRY: the route projection. The flat `path` to `labelKey` list the router consumes.
 *      Derived from the catalog, so the two can never drift.
 *
 * The tree and the routes are two PROJECTIONS of one catalog. `nav-shape.test.ts` asserts they stay
 * in sync (every catalog surface appears in the tree exactly once; every tree leaf resolves to a
 * catalog surface, hence to a route). That sync test is the guard that replaces the old coupling:
 * with the tree and the registry independently authored, a route with no tree row, or a tree row
 * with no route, is now a loud test failure rather than a silent 404 or an orphaned screen.
 *
 * NAV_RAIL is the RESOLVED tree (leaves joined to their catalog labels and glyphs), the shape the
 * Shell renders. NAV_ITEMS is the flat, rail-ordered leaf list the router's index redirect, the
 * command palette and the first-run landing all consume. Both are derived, never authored.
 */

import { BOOK_AREAS, type BookArea } from '../../../src/core/settings/bookAreas.js';

/** No row: the default of the book layer (a tree with every area, as the editor and the tests read it). */
const NO_ROWS: ReadonlySet<string> = new Set();

/** The rail icon set. One name per surface; the mapping lives in nav-icons.tsx. */
export type NavIconName =
  | 'search'
  | 'self'
  | 'setup'
  | 'migration'
  | 'operations'
  | 'environments'
  | 'configuration'
  | 'members'
  | 'customization'
  | 'automations'
  | 'accounts'
  | 'journal'
  | 'periods'
  | 'vat'
  | 'fx'
  | 'contacts'
  | 'items'
  | 'prices'
  | 'files'
  | 'documents'
  | 'payments'
  | 'openItems'
  | 'dunning'
  | 'bank'
  | 'bankAccounts'
  | 'reconciliation'
  | 'reports'
  | 'bills'
  | 'recurring'
  | 'containers'
  | 'projects'
  | 'time'
  | 'tasks'
  | 'deals'
  | 'inventory'
  | 'personal'
  | 'correspondence'
  | 'agent'
  | 'overview'
  // Menu icons (owner pick B, 22.11.2026): the pages and groups that shared a glyph.
  | 'attention'
  | 'turnover'
  | 'cashRegister'
  | 'insights'
  | 'creditorPayments'
  | 'quotes'
  | 'captureInbox'
  | 'export'
  | 'sales'
  | 'purchasing'
  | 'masterData'
  // D257 item 1: the Bereiche settings area and the six Betriebsart tiles of "Anlegen".
  | 'areas'
  | 'bizService'
  | 'bizShop'
  | 'bizFood'
  | 'bizBuild'
  | 'bizClub'
  | 'bizAll'
  // The rail's own glyphs (D178): not surface icons, drawn by the same one-svg module (nav-icons.tsx).
  | 'star'
  | 'starFilled'
  | 'menu'
  | 'grip'
  | 'chevron'
  | 'arrowUp'
  | 'arrowDown'
  | 'rename';

// --- 1. The surface catalog: the single source of truth ------------------------------------------

/**
 * One routable Studio surface.
 *
 * `navId` is the STABLE IDENTITY, the key a per-user override (a favourite pin, a rename alias, a
 * collapse flag) attaches to. It is deliberately separate from `path`: a slug is a deep-link
 * contract that may one day change, and a user's pinned favourite must survive that change. The two
 * happen to coincide today (the navId is the slug without its leading slash), and nothing asserts
 * they must, precisely so they can diverge later.
 *
 * FIELD ORDER IS LOAD-BEARING: `path` then `labelKey` must stay adjacent and lead the object, because
 * `scripts/generate-orientation.mjs` reads the pair off this file with a regex to build its surface
 * map. Reorder them and the generated ORIENTATION.md drifts.
 */
export interface Surface {
  path: string;
  labelKey: string;
  icon: NavIconName;
  navId: string;
}

/**
 * Every routable surface, authored once. Order here does not affect the rail (NAV_TREE owns rail
 * order) nor routing (the router matches by path); it is grouped to read alongside the tree below.
 */
export const SURFACE_CATALOG: readonly Surface[] = [
  // Top cluster: the ambient, cross-module surfaces (overview, search, agent).
  { path: '/overview', labelKey: 'nav.overview', icon: 'overview', navId: 'overview' },
  // D303 (owner, 20.12.2026): Insights, a board of charts per person and book, in the menu of every book from the start.
  { path: '/insights', labelKey: 'nav.insights', icon: 'insights', navId: 'insights' },
  { path: '/search', labelKey: 'nav.search', icon: 'search', navId: 'search' },
  { path: '/agent', labelKey: 'nav.agent', icon: 'agent', navId: 'agent' },

  // Workspace cluster: set up once, touched rarely (access, customization, automation, onboarding).
  // D202: the Einstellungen, a home of ten area tiles and one page per area (`/settings/<area>`).
  { path: '/settings', labelKey: 'nav.settings', icon: 'setup', navId: 'settings-home' },
  { path: '/setup', labelKey: 'nav.setup', icon: 'setup', navId: 'setup' },
  { path: '/operations', labelKey: 'nav.operations', icon: 'operations', navId: 'operations' },
  { path: '/members', labelKey: 'nav.members', icon: 'members', navId: 'members' },
  { path: '/konzern', labelKey: 'nav.konzern', icon: 'members', navId: 'konzern' },
  { path: '/konzern-einstellungen', labelKey: 'nav.konzernSettings', icon: 'setup', navId: 'konzern-settings' },
  { path: '/customization', labelKey: 'nav.customization', icon: 'customization', navId: 'customization' },
  // G23 (D230): the workspace's forms, and its setup as one file. Pages of the Einstellungen (areas Firma, Daten).
  { path: '/forms', labelKey: 'nav.forms', icon: 'customization', navId: 'forms' },
  { path: '/configuration', labelKey: 'nav.configuration', icon: 'configuration', navId: 'configuration' },
  { path: '/automations', labelKey: 'nav.automations', icon: 'automations', navId: 'automations' },
  { path: '/extensions', labelKey: 'nav.extensions', icon: 'customization', navId: 'extensions' },
  { path: '/writing-style', labelKey: 'nav.writingStyle', icon: 'correspondence', navId: 'writing-style' },
  // D178 point 7: the person's own preferences (look and arrangement), every member, no capability.
  { path: '/my-settings', labelKey: 'nav.mySettings', icon: 'setup', navId: 'my-settings' },
  // N00: the Hausbuch, the house notes every agent reads first in workspace_brief.
  { path: '/hausbuch', labelKey: 'nav.hausbuch', icon: 'setup', navId: 'hausbuch' },
  { path: '/document-templates', labelKey: 'nav.documentTemplates', icon: 'documents', navId: 'document-templates' },
  { path: '/contact-templates', labelKey: 'nav.contactTemplates', icon: 'contacts', navId: 'contact-templates' },
  { path: '/dispatch', labelKey: 'nav.dispatch', icon: 'documents', navId: 'dispatch' },
  { path: '/migration', labelKey: 'nav.migration', icon: 'migration', navId: 'migration' },
  // A04 (02.12.2026): the Eröffnungsbilanz as its own step, linked from Einrichten; off the rail.
  { path: '/opening-balance', labelKey: 'nav.openingBalance', icon: 'migration', navId: 'opening-balance' },
  { path: '/environments', labelKey: 'nav.environments', icon: 'environments', navId: 'environments' },
  { path: '/onboarding', labelKey: 'nav.onboarding', icon: 'setup', navId: 'onboarding' },
  { path: '/first-run', labelKey: 'nav.firstRun', icon: 'setup', navId: 'first-run' },

  // The two every-morning queues (tasks, attention) and local correspondence.
  { path: '/tasks', labelKey: 'nav.tasks', icon: 'tasks', navId: 'tasks' },
  { path: '/attention', labelKey: 'nav.attention', icon: 'attention', navId: 'attention' },
  // The Einrichten hub (02.12.2026): what is set up, what is open, never a gate.
  { path: '/einrichten', labelKey: 'nav.einrichten', icon: 'setup', navId: 'einrichten' },
  { path: '/correspondence', labelKey: 'nav.correspondence', icon: 'correspondence', navId: 'correspondence' },

  // Projects.
  { path: '/projects', labelKey: 'nav.projects', icon: 'projects', navId: 'projects' },
  { path: '/time', labelKey: 'nav.time', icon: 'time', navId: 'time' },
  { path: '/personal', labelKey: 'nav.personal', icon: 'personal', navId: 'personal' },

  // Master data: the registers you browse and search, including the inventory and fixed-asset families.
  { path: '/accounts', labelKey: 'nav.accounts', icon: 'accounts', navId: 'accounts' },
  { path: '/contacts', labelKey: 'nav.contacts', icon: 'contacts', navId: 'contacts' },
  { path: '/items', labelKey: 'nav.items', icon: 'items', navId: 'items' },
  { path: '/prices', labelKey: 'nav.prices', icon: 'prices', navId: 'prices' },
  { path: '/inventory', labelKey: 'nav.inventory', icon: 'inventory', navId: 'inventory' },
  { path: '/warehouses', labelKey: 'nav.warehouses', icon: 'inventory', navId: 'warehouses' },
  { path: '/lot-serial-tracking', labelKey: 'nav.lotSerial', icon: 'inventory', navId: 'lot-serial-tracking' },
  { path: '/inventory-movements', labelKey: 'nav.inventoryMovements', icon: 'inventory', navId: 'inventory-movements' },
  { path: '/inventory-valuation', labelKey: 'nav.inventoryValuation', icon: 'inventory', navId: 'inventory-valuation' },
  { path: '/inventory-valuation-runs', labelKey: 'nav.inventoryValuationRuns', icon: 'inventory', navId: 'inventory-valuation-runs' },
  { path: '/stock-repeats', labelKey: 'nav.stockRepeats', icon: 'recurring', navId: 'stock-repeats' },
  { path: '/cycle-counts', labelKey: 'nav.cycleCounts', icon: 'inventory', navId: 'cycle-counts' },
  { path: '/inventory-adjustments', labelKey: 'nav.inventoryAdjustments', icon: 'inventory', navId: 'inventory-adjustments' },
  { path: '/inventory-reason-codes', labelKey: 'nav.inventoryReasonCodes', icon: 'inventory', navId: 'inventory-reason-codes' },
  { path: '/inventory-alerts', labelKey: 'nav.inventoryAlerts', icon: 'inventory', navId: 'inventory-alerts' },
  { path: '/files', labelKey: 'nav.files', icon: 'files', navId: 'files' },
  { path: '/asset-categories', labelKey: 'nav.assetCategories', icon: 'accounts', navId: 'asset-categories' },
  { path: '/assets', labelKey: 'nav.assets', icon: 'items', navId: 'assets' },
  { path: '/depreciation', labelKey: 'nav.depreciation', icon: 'accounts', navId: 'depreciation' },
  { path: '/asset-locations', labelKey: 'nav.assetLocations', icon: 'files', navId: 'asset-locations' },
  { path: '/depreciation-runs', labelKey: 'nav.depreciationRuns', icon: 'accounts', navId: 'depreciation-runs' },
  { path: '/asset-reconciliation', labelKey: 'nav.assetReconciliation', icon: 'accounts', navId: 'asset-reconciliation' },
  { path: '/asset-maintenance', labelKey: 'nav.assetMaintenance', icon: 'items', navId: 'asset-maintenance' },
  { path: '/asset-reports', labelKey: 'nav.assetReports', icon: 'reports', navId: 'asset-reports' },

  // Sales.
  { path: '/deals', labelKey: 'nav.deals', icon: 'deals', navId: 'deals' },
  { path: '/forecast', labelKey: 'nav.forecast', icon: 'reports', navId: 'forecast' },
  { path: '/quotes', labelKey: 'nav.quotes', icon: 'quotes', navId: 'quotes' },
  { path: '/sales-orders', labelKey: 'nav.salesOrders', icon: 'documents', navId: 'sales-orders' },
  { path: '/documents', labelKey: 'nav.documents', icon: 'documents', navId: 'documents' },
  { path: '/open-items', labelKey: 'nav.openItems', icon: 'openItems', navId: 'open-items' },
  { path: '/dunning', labelKey: 'nav.dunning', icon: 'dunning', navId: 'dunning' },
  { path: '/recurring', labelKey: 'nav.recurring', icon: 'recurring', navId: 'recurring' },
  { path: '/containers', labelKey: 'nav.containers', icon: 'containers', navId: 'containers' },

  // Purchasing.
  { path: '/requisitions', labelKey: 'nav.requisitions', icon: 'bills', navId: 'requisitions' },
  { path: '/purchasing', labelKey: 'nav.purchasing', icon: 'bills', navId: 'purchasing' },
  { path: '/po-versions', labelKey: 'nav.poVersions', icon: 'bills', navId: 'po-versions' },
  { path: '/goods-receipts', labelKey: 'nav.goodsReceipts', icon: 'bills', navId: 'goods-receipts' },
  { path: '/landed-costs', labelKey: 'nav.landedCosts', icon: 'bills', navId: 'landed-costs' },
  { path: '/supplier-returns', labelKey: 'nav.supplierReturns', icon: 'bills', navId: 'supplier-returns' },
  { path: '/bills', labelKey: 'nav.bills', icon: 'bills', navId: 'bills' },
  { path: '/three-way-match', labelKey: 'nav.threeWayMatch', icon: 'bills', navId: 'three-way-match' },
  { path: '/procurement-analytics', labelKey: 'nav.procurementAnalytics', icon: 'reports', navId: 'procurement-analytics' },
  { path: '/capture-inbox', labelKey: 'nav.captureInbox', icon: 'captureInbox', navId: 'capture-inbox' },

  // Bank.
  { path: '/payments', labelKey: 'nav.payments', icon: 'payments', navId: 'payments' },
  { path: '/creditor-payments', labelKey: 'nav.creditorPayments', icon: 'creditorPayments', navId: 'creditor-payments' },
  // A2: the bank inbox replaced the Abgleich screen; `/reconciliation` stays as a redirect in the
  // router (REDIRECTS), so old links and the engine's deep links land here.
  { path: '/bank', labelKey: 'nav.bankInbox', icon: 'reconciliation', navId: 'bank-inbox' },
  { path: '/bank-accounts', labelKey: 'nav.bankAccounts', icon: 'bankAccounts', navId: 'bank-accounts' },
  // A42: the Umsatz review, the settlement events of a period before they are booked.
  { path: '/umsatz', labelKey: 'nav.umsatz', icon: 'turnover', navId: 'umsatz' },
  // D243 cluster R: the Kasse, its cash book, count, takings, counter sale and registers.
  { path: '/kasse', labelKey: 'nav.kasse', icon: 'cashRegister', navId: 'kasse' },

  // Accounting. `/mwst` and `/vat` nest under the MWST parent in the tree. Abrechnung dropped its
  // "MWST-" prefix (the parent already says it); the /vat row keeps it as "MWST-Einstellungen" since
  // D152, because a bare "Einstellungen" read the same as the Einstellungen group heading, which opens
  // /setup. The ROUTES are untouched.
  { path: '/journal', labelKey: 'nav.journal', icon: 'journal', navId: 'journal' },
  // G22 §11: the one page for closing a month and a year. It took over Perioden, Checklisten and Fremdwährung; it keeps
  // the navId of the periods page, so a pinned favourite, a rename and a hidden row survive the move.
  { path: '/abschluss', labelKey: 'nav.closing', icon: 'periods', navId: 'periods' },
  { path: '/wechselkurse', labelKey: 'nav.fx', icon: 'fx', navId: 'fx' },
  { path: '/mwst', labelKey: 'nav.mwst.group', icon: 'vat', navId: 'mwst' },
  { path: '/vat', labelKey: 'nav.mwst.settings', icon: 'vat', navId: 'vat' },
  { path: '/reports', labelKey: 'nav.reports', icon: 'reports', navId: 'reports' },

  // Treuhänder review and export.
  { path: '/review', labelKey: 'nav.review', icon: 'tasks', navId: 'review' },
  { path: '/export', labelKey: 'nav.export', icon: 'export', navId: 'export' },
];

/** Catalog lookup by `navId`. Built once; the resolver and the sync test both read it. */
const SURFACE_BY_ID: ReadonlyMap<string, Surface> = new Map(
  SURFACE_CATALOG.map((surface) => [surface.navId, surface]),
);

/**
 * The one catalog surface a `navId` names, or undefined when the id names no destination (a group or
 * parent navId, or a stale favourite whose surface was removed). The Favoriten lane (A3) reads this
 * to resolve a pinned navId into a routable row: only a LEAF can be a favourite, because only a leaf
 * has a path, and a favourite that no longer resolves is silently dropped rather than shown broken.
 */
export function surfaceByNavId(navId: string): Surface | undefined {
  return SURFACE_BY_ID.get(navId);
}

// --- 2. The nav tree: the rail projection, referencing surfaces by navId -------------------------

/** A rail LEAF: a pointer to a catalog surface by its stable `navId`. Carries no path and no label
 *  of its own, so reordering, renaming (via a future alias) or favouriting a leaf never touches the
 *  route the `navId` resolves to. */
export interface NavTreeLeaf {
  navId: string;
}

/**
 * A rail PARENT: a heading that groups sibling surfaces and carries no route of its OWN in the catalog.
 *
 * A parent has no catalog path, so it is never a tree destination in its own right and the model keeps
 * it pathless (the sync test asserts this). What changed is the click behaviour, not the model: D135
 * made a parent row navigate to its FIRST child leaf, and D201 (owner, 15.11.2026) replaced that with
 * its overview page (`areaPath`, the one GroupOverview surface) AND an expand, so the header shows
 * everything under it at once. The chevron keeps the pure expand/collapse toggle. Its own `navId` is
 * the stable key a per-user collapse flag and its overview attach to (A1 needs collapsible parents).
 */
export interface NavTreeParent {
  navId: string;
  labelKey: string;
  icon: NavIconName;
  children: readonly NavTreeLeaf[];
}

/** One row of a tree group: a leaf, or a parent holding leaves. */
export type NavTreeNode = NavTreeLeaf | NavTreeParent;

/** A tree GROUP: a stable `navId` (the collapse-state key for the whole cluster), an optional header
 *  (null renders a bare, headerless cluster) and its ordered rows. */
export interface NavTreeGroup {
  navId: string;
  labelKey: string | null;
  items: readonly NavTreeNode[];
}

/** Narrow a tree node to a parent. The discriminant is `children`, the field only a parent has. */
export function isNavTreeParent(node: NavTreeNode): node is NavTreeParent {
  return (node as NavTreeParent).children !== undefined;
}

/** A tiny authoring helper so a leaf reads as `leaf('journal')` rather than `{ navId: 'journal' }`. */
const leaf = (navId: string): NavTreeLeaf => ({ navId });

/**
 * The rail, top to bottom. Grouping, order and nesting live HERE and nowhere else, so this is the
 * one structure a personalization layer rearranges. The placement rationale for each row is kept
 * beside the row it explains.
 *
 * Every row's LABEL is unique per locale (D152 rule 3): two rows reading the same, opening different
 * places, is a twin the reader has to open both of to tell apart. `nav-labels.test.ts` holds this over
 * the merged catalogue; a heading may share its word only with the leaf it lands on.
 */
export const NAV_TREE: readonly NavTreeGroup[] = [
  {
    // D210: the two daily doors, headerless and FIRST (the index redirect targets the first leaf). The
    // Übersicht is the landing page; Pendenzen is everything that waits for the person, Aufgaben and
    // the agent's Vorschläge included, so neither needs a row of its own. Search lives in the palette
    // field above the tree (Cmd K), the agent's archive behind the settings gear.
    navId: 'overview-cluster',
    labelKey: null,
    items: [leaf('overview'), leaf('insights'), leaf('attention'), leaf('einrichten')],
  },
  {
    // Bank: the bank inbox first (every bank line lands there), then turnover, the payment verbs and the
    // rarely touched Bankkonten register.
    navId: 'bank',
    labelKey: 'nav.group.bank',
    items: [leaf('bank-inbox'), leaf('umsatz'), leaf('payments'), leaf('kasse'), leaf('bank-accounts')],
  },
  {
    // Sales: the pipeline (deals), the documents (quotes, orders, Belege), the receivable's chase (open
    // items, dunning) and the standing recurring series. Pipeline and orders are compact-hidden (D210).
    navId: 'sales',
    labelKey: 'nav.group.sales',
    items: [
      leaf('deals'),
      leaf('quotes'),
      leaf('sales-orders'),
      leaf('documents'),
      leaf('open-items'),
      leaf('dunning'),
      leaf('recurring'),
      leaf('containers'),
    ],
  },
  {
    // Purchasing: the creditor mirror of Verkauf, from the internal demand through the PO, receipt and
    // match, to the bill and its payment (D210 moved Kreditorenzahlungen here from Bank). In the compact
    // menu only the bill, the capture inbox and the bill payments show.
    navId: 'purchasing',
    labelKey: 'nav.group.purchasing',
    items: [
      leaf('requisitions'),
      leaf('purchasing'),
      leaf('po-versions'),
      leaf('goods-receipts'),
      leaf('landed-costs'),
      leaf('supplier-returns'),
      leaf('bills'),
      leaf('three-way-match'),
      leaf('capture-inbox'),
      leaf('creditor-payments'),
    ],
  },
  {
    // Accounting (D210): the ledger and everything that reads it. The chart of accounts joins the
    // journal it books into, MWST is one row (its settings live on the Einstellungen page), and the
    // former Berichte and Treuhänder groups fold in after the period work. The report builder, the
    // analytics, the forecast, FX and the fiduciary review are compact-hidden.
    navId: 'accounting',
    labelKey: 'nav.group.accounting',
    items: [
      leaf('journal'),
      leaf('accounts'),
      leaf('mwst'),
      leaf('periods'),
      leaf('fx'),
      leaf('reports'),
      leaf('procurement-analytics'),
      // Anlagen (assets-3, 22.12.2026): ONE page, under Buchhaltung by the owner's word. Runs, categories, locations,
      // methods, reconciliation and maintenance keep their routes and open from it, so none needs a row of its own.
      leaf('assets'),
      leaf('asset-reports'),
      leaf('forecast'),
      leaf('review'),
      leaf('export'),
    ],
  },
  {
    // Master data: the registers you browse and search. Contacts lead, then items, files and the local
    // correspondence with those contacts (D210 moved it from the top). The two large families fold
    // behind parents (D118 A2): Lager is one; Anlagen became one page under Buchhaltung (assets-3).
    navId: 'master-data',
    labelKey: 'nav.group.masterData',
    items: [
      leaf('contacts'),
      leaf('items'),
      leaf('prices'),
      leaf('files'),
      leaf('correspondence'),
      {
        // Lager (D01): the whole inventory family as one collapsible parent, `inventory` leading.
        navId: 'lager-group',
        labelKey: 'nav.parent.lager',
        icon: 'inventory',
        children: [
          leaf('inventory'),
          leaf('warehouses'),
          leaf('lot-serial-tracking'),
          leaf('inventory-movements'),
          leaf('inventory-valuation'),
          leaf('inventory-valuation-runs'),
          leaf('stock-repeats'),
          leaf('cycle-counts'),
          leaf('inventory-adjustments'),
          leaf('inventory-reason-codes'),
          leaf('inventory-alerts'),
        ],
      },
    ],
  },
  {
    // Projects: the master, the timesheet and Personal (HR-lite). Compact-hidden as a whole (D210).
    navId: 'projects',
    labelKey: 'nav.group.projects',
    items: [leaf('projects'), leaf('time'), leaf('personal')],
  },
];

/**
 * Routed surfaces that are deliberately NOT rail rows. The router and the command palette still carry
 * every one of them, so each is a Cmd K away.
 *
 * - K-05 (D137): the first-run door is the pre-workspace screen.
 * - D210: the Einstellungen pages. The footer gear opens `/settings`, one page whose areas link every
 *   page below (`src/core/settings/areas.ts`), so fifteen menu rows became one icon. `/vat` (the MWST
 *   settings) and `/agent` (what the agent may do, its conversations) are linked from there too.
 * - D210: Suche is the palette field above the tree (its full results page stays at `/search`), and
 *   Aufgaben due soon arrive in Pendenzen (`attention.tasks_due_days`); `/tasks` keeps the full list.
 */
export const OFF_RAIL: ReadonlySet<string> = new Set([
  'first-run',
  'search',
  'agent',
  'tasks',
  'vat',
  'settings-home',
  'setup',
  'operations',
  'my-settings',
  'hausbuch',
  'members',
  'konzern',
  'konzern-settings',
  'customization',
  'forms',
  'configuration',
  'automations',
  'extensions',
  'writing-style',
  'document-templates',
  'contact-templates',
  'dispatch',
  'migration',
  'environments',
  'onboarding',
  'opening-balance',
  // assets-3: the pages of Anlagen open from the one row «Anlagen».
  'asset-categories',
  'depreciation',
  'asset-locations',
  'depreciation-runs',
  'asset-reconciliation',
  'asset-maintenance',
]);

/** D210: `nav.menu_scope`, the person's menu: compact (default) or every page of the book's areas. */
export type MenuScope = 'compact' | 'all';
export const MENU_SCOPES: readonly MenuScope[] = ['compact', 'all'];

/**
 * D257 item 1: THE ROWS OF EACH OPTIONAL AREA. An area the book switched off (`areas.<id>` = false, a WORKSPACE
 * setting, `src/core/settings/bookAreas.ts`) leaves these rows out of the menu of every person in the book. Row
 * keys as in `MenuLayout.hidden`: a page or a parent by navId. Every row not named here is core and shows in every
 * book. `nav-areas.test.ts` holds that no row is named twice and that every name is a row of the tree.
 */
export const AREA_ROWS: Readonly<Record<BookArea, readonly string[]>> = {
  kasse: ['kasse'],
  offerten: ['quotes'],
  pipeline: ['deals', 'forecast'],
  auftraege: ['sales-orders'],
  mahnwesen: ['dunning'],
  serien: ['recurring'],
  kreditoren: ['bills', 'capture-inbox', 'creditor-payments'],
  bestellungen: ['requisitions', 'purchasing', 'po-versions', 'goods-receipts', 'landed-costs', 'supplier-returns', 'three-way-match', 'procurement-analytics'],
  // Gebinde stands in Verkauf and belongs to Lager; a book with `containers.deposits` on keeps its row either way.
  lager: ['lager-group', 'containers'],
  anlagen: ['assets', 'asset-reports'],
  projekte: ['projects', 'time'],
  personal: ['personal'],
  fx: ['fx'],
  korrespondenz: ['correspondence'],
};

/**
 * The rows the book leaves out of every person's menu: the rows of each area that is off. `areasOn` is the set
 * of areas the book shows; while the book's answer is not known it is the registry defaults
 * (`DEFAULT_BOOK_AREAS`), so the menu never flashes rows a book may not show.
 */
export function bookHiddenRows(areasOn: ReadonlySet<BookArea>): Set<string> {
  const out = new Set<string>();
  for (const area of BOOK_AREAS) if (!areasOn.has(area)) for (const row of AREA_ROWS[area]) out.add(row);
  return out;
}

/**
 * D210, narrowed by D257: the SPECIALIST pages the person's compact menu (`nav.menu_scope = compact`, the default)
 * leaves out; `all` shows them. Which AREAS show is no longer the person's: it is the book's (`AREA_ROWS`), and
 * the person layer only ever hides more, never shows an area the book switched off (a pinned favourite shows
 * anyway, its own lane). So these are the advanced pages inside rows the book shows: the
 * fiduciary review, and the analyses of three areas (shown only while their area is on).
 * Every one stays routed, in the palette, and pinnable as a favourite.
 */
export const COMPACT_HIDDEN: ReadonlySet<string> = new Set(['review', 'forecast', 'procurement-analytics', 'asset-reports']);

/** The rows the menu leaves out for a person: what the book hides, then the person's scope. */
export function menuHiddenRows(bookHidden: ReadonlySet<string>, scope: MenuScope): Set<string> {
  return new Set(scope === 'compact' ? [...bookHidden, ...COMPACT_HIDDEN] : bookHidden);
}

// --- 3. The route registry: the route projection the router consumes -----------------------------

/** One routable path and the label its Placeholder shows until the surface lands. The router builds
 *  its route table from this list; it never reads NAV_TREE, so the rail can be rearranged freely. */
export interface RouteEntry {
  path: string;
  labelKey: string;
  navId: string;
}

/** Every routable surface as a route, a pure projection of the catalog. */
export const ROUTE_REGISTRY: readonly RouteEntry[] = SURFACE_CATALOG.map((surface) => ({
  path: surface.path,
  labelKey: surface.labelKey,
  navId: surface.navId,
}));

// --- The resolved rail (NAV_RAIL) and the flat leaf list (NAV_ITEMS), both derived ---------------

/**
 * A resolved rail LEAF: a tree leaf joined to its catalog surface. Carries `path`, `labelKey`, the
 * stable `navId`, and its glyph. Since D201 (owner, 15.11.2026: "icons on every row") the glyph is
 * present at EVERY level, a nested child included: the indentation still carries the hierarchy, and
 * the glyph lets a person find a row by its shape. Before D201 a nested child carried none.
 */
export interface NavItem {
  navId: string;
  path: string;
  labelKey: string;
  icon?: NavIconName;
}

/** A resolved rail PARENT: its own label and glyph, plus its resolved children. */
export interface NavParent {
  navId: string;
  labelKey: string;
  icon: NavIconName;
  children: readonly NavItem[];
}

/** One resolved row: a destination or a parent holding destinations. */
export type NavNode = NavItem | NavParent;

/** A resolved GROUP: header (or null) and its resolved rows. */
export interface NavGroup {
  navId: string;
  labelKey: string | null;
  items: readonly NavNode[];
}

/** Narrow a resolved node to a parent. The discriminant is `children`, the field only a parent has. */
export function isNavParent(node: NavNode): node is NavParent {
  return (node as NavParent).children !== undefined;
}

/** Resolve one leaf against the catalog, with its glyph at every level (D201). Throws on an unknown
 *  `navId`: a tree leaf with no catalog surface is a defect the sync test also catches, but failing
 *  loudly at load is the belt to that test's braces. */
function resolveLeaf(node: NavTreeLeaf): NavItem {
  const surface = SURFACE_BY_ID.get(node.navId);
  if (surface === undefined) {
    throw new Error(`nav tree references unknown surface navId: ${node.navId}`);
  }
  return { navId: surface.navId, path: surface.path, labelKey: surface.labelKey, icon: surface.icon };
}

/**
 * Resolve a tree (the canonical one, or a future personalized one) into the render model the Shell
 * consumes. Exported so a later personalization layer can reuse it on a rearranged tree: the
 * resolution rules (the glyph, the catalog join) live in exactly one place.
 */
export function resolveNavTree(tree: readonly NavTreeGroup[]): readonly NavGroup[] {
  return tree.map((group) => ({
    navId: group.navId,
    labelKey: group.labelKey,
    items: group.items.map((node) =>
      isNavTreeParent(node)
        ? {
            navId: node.navId,
            labelKey: node.labelKey,
            icon: node.icon,
            children: node.children.map((child) => resolveLeaf(child)),
          }
        : resolveLeaf(node),
    ),
  }));
}

/** The resolved rail the Shell renders. */
export const NAV_RAIL: readonly NavGroup[] = resolveNavTree(NAV_TREE);

/**
 * Every DESTINATION, flattened in rail order, parents dissolved into their children in place. The
 * index redirect lands on `NAV_ITEMS[0]`, and the command palette and first-run on-ramp list these
 * in this order. Parents contribute nothing: they have no destination.
 */
export const NAV_ITEMS: readonly NavItem[] = NAV_RAIL.flatMap((group) =>
  group.items.flatMap((node) => (isNavParent(node) ? node.children : [node])),
);

/**
 * The path of the FIRST destination beneath a resolved group or parent: its first leaf, or, when the
 * first row is itself a nested parent, that parent's first leaf (recursing). D135 made this the
 * header's click target; since D201 the header opens its overview (`areaPath`) instead, and this stays
 * the node's natural first page for any caller that needs one. Returns null only for the degenerate
 * case of a group with no leaf anywhere beneath it, which the canonical tree never contains.
 */
export function firstLeafPath(node: NavGroup | NavParent): string | null {
  const rows: readonly NavNode[] = 'children' in node ? node.children : node.items;
  for (const row of rows) {
    if (isNavParent(row)) {
      const nested = firstLeafPath(row);
      if (nested !== null) return nested;
    } else {
      return row.path;
    }
  }
  return null;
}

// --- The area overviews (D201): one page of tiles per group and per nested parent -------------------

/**
 * D201 (owner, 15.11.2026, menu pick A): every headed group and every nested parent has an OVERVIEW
 * page, its children as tiles with a live search on top, and a click on its header in the rail opens
 * that page AND expands the node. It is one routed surface (`app/src/surfaces/GroupOverview/`) on one
 * parameterised route, never a catalog surface per group: a group is not a destination of the tree,
 * so the catalog and the tree stay in their one-to-one sync and the router carries this route beside
 * the registry. The param is the node's stable `navId` (the groups and the parents share no id).
 */
export const AREA_ROUTE = '/area/:groupId';

/** The overview path of a headed group or a nested parent. */
export function areaPath(navId: string): string {
  return `/area/${encodeURIComponent(navId)}`;
}

/** The navId an overview path names, or null for any other path. */
export function areaNavIdOf(pathname: string): string | null {
  const match = /^\/area\/([^/]+)\/?$/.exec(pathname);
  if (match === null) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** A resolved overview: the node itself and the collapsible nodes that hold it (itself included). */
export type AreaNode =
  | { kind: 'group'; navId: string; labelKey: string; items: readonly NavNode[]; ancestors: Set<string> }
  | { kind: 'parent'; navId: string; labelKey: string; icon: NavIconName; items: readonly NavItem[]; ancestors: Set<string> };

/**
 * The headed group or nested parent `navId` names in `rail` (the personal one, or the canonical
 * NAV_RAIL), or null. A headerless cluster has no overview: it has no header to click.
 */
export function findAreaIn(rail: readonly NavGroup[], navId: string): AreaNode | null {
  for (const group of rail) {
    if (group.labelKey !== null && group.navId === navId) {
      return { kind: 'group', navId, labelKey: group.labelKey, items: group.items, ancestors: new Set([navId]) };
    }
    for (const node of group.items) {
      if (isNavParent(node) && node.navId === navId) {
        const ancestors = new Set(group.labelKey === null ? [navId] : [group.navId, navId]);
        return { kind: 'parent', navId, labelKey: node.labelKey, icon: node.icon, items: node.children, ancestors };
      }
    }
  }
  return null;
}

// --- Active-route resolution: which leaf owns a URL, and which collapsible nodes hold it ----------

/** A leaf OWNS a pathname when the URL is the leaf's path or a segment beneath it (a detail route).
 *  This is what decides the active pill and the auto-expand chain, and it never touches routing. */
function leafOwnsPath(leafPath: string, pathname: string): boolean {
  return pathname === leafPath || pathname.startsWith(`${leafPath}/`);
}

/**
 * Resolve a URL to the rail node that owns it: the active leaf's navId and the set of COLLAPSIBLE
 * ancestor navIds (the headed group, and the parent when the leaf is nested) that must be expanded
 * for the active item to be visible. A headerless cluster contributes no ancestor, because it never
 * collapses. Returns an empty ancestor set and a null leaf when no leaf matches (a non-nav route).
 *
 * The longest matching leaf path wins, so `/documents/new` resolves to `/documents` and not to a
 * shorter accidental prefix. This is the one place the Shell learns, without reading routing, both
 * what to mark current and what to open.
 */
export function resolveActiveNav(pathname: string): { leafNavId: string | null; ancestors: Set<string> } {
  let bestLength = -1;
  let leafNavId: string | null = null;
  let ancestors: Set<string> = new Set();
  const consider = (leafPath: string, navId: string, anc: Set<string>): void => {
    if (!leafOwnsPath(leafPath, pathname)) return;
    if (leafPath.length > bestLength) {
      bestLength = leafPath.length;
      leafNavId = navId;
      ancestors = anc;
    }
  };
  for (const group of NAV_RAIL) {
    // A headerless cluster (labelKey null) never collapses, so it is not an ancestor to expand.
    const groupAncestor = group.labelKey === null ? [] : [group.navId];
    for (const node of group.items) {
      if (isNavParent(node)) {
        for (const child of node.children) {
          consider(child.path, child.navId, new Set([...groupAncestor, node.navId]));
        }
      } else {
        consider(node.path, node.navId, new Set(groupAncestor));
      }
    }
  }
  return { leafNavId, ancestors };
}

/**
 * `resolveActiveNav` over ANY resolved rail (the personal one included). Same rules: the longest
 * matching leaf path wins, a headerless cluster contributes no collapsible ancestor.
 */
export function resolveActiveIn(
  rail: readonly NavGroup[],
  pathname: string,
): { leafNavId: string | null; ancestors: Set<string> } {
  let bestLength = -1;
  let leafNavId: string | null = null;
  let ancestors: Set<string> = new Set();
  const consider = (leafPath: string, navId: string, anc: readonly string[]): void => {
    if (!leafOwnsPath(leafPath, pathname)) return;
    if (leafPath.length > bestLength) {
      bestLength = leafPath.length;
      leafNavId = navId;
      ancestors = new Set(anc);
    }
  };
  for (const group of rail) {
    const groupAncestor = group.labelKey === null ? [] : [group.navId];
    for (const node of group.items) {
      if (isNavParent(node)) {
        for (const child of node.children) consider(child.path, child.navId, [...groupAncestor, node.navId]);
      } else {
        consider(node.path, node.navId, groupAncestor);
      }
    }
  }
  return { leafNavId, ancestors };
}

// --- 4. The personal menu (D178 point 6): a per-person VIEW over the canonical tree ---------------
//
// The canonical NAV_TREE above stays the one authored taxonomy: documentation, support and the agent
// name pages by it, it is the default, and it is the reset target. A person may reorder the headed
// groups, reorder the rows inside a container, move a row into another container and hide any row or
// group. That arrangement is stored as `nav.menu_layout` (G00 §10, per person per workspace) and is a
// projection: the router never reads it, so a hidden page stays one search away.
//
// THE CONTAINERS. The three canonical headerless clusters (overview, queues, correspondence) are ONE
// container here, `TOP_CONTAINER`, rendered first and never collapsible: the daily doors stay on top
// (D118 A2) and no headed group can be dragged above them. Every headed group is a container of its
// rows (leaves and nested parents); every nested parent is a container of leaves. A leaf may live in
// any container; a parent only in a headed group (never in the top block, never in another parent).

/** The id of the always-visible top block (the canonical headerless clusters, merged). */
export const TOP_CONTAINER = 'top';

/**
 * THE ROW KEY. Three headed groups share their navId with a page inside them (`projects`, `purchasing`,
 * `reports`: the group "Einkauf" holds the page "Bestellungen", navId `purchasing`). Containers are
 * unambiguous (a page is never a container), but a list of hidden rows, an edit and a focused row are
 * not, so a headed group is addressed as `group:<navId>` wherever rows of both kinds meet. A page and
 * a nested parent keep their plain navId.
 */
export const GROUP_KEY_PREFIX = 'group:';

/** The row key of a headed group. */
export function groupKey(navId: string): string {
  return `${GROUP_KEY_PREFIX}${navId}`;
}

/** Whether a row key names a headed group. */
export function isGroupKey(key: string): boolean {
  return key.startsWith(GROUP_KEY_PREFIX);
}

/** The navId a row key names (a group key without its prefix, any other key as is). */
export function navIdOfKey(key: string): string {
  return isGroupKey(key) ? key.slice(GROUP_KEY_PREFIX.length) : key;
}

/** A personal layout, normalised against the catalog. */
export interface MenuLayout {
  /** The headed groups' navIds, top to bottom (the top block is always first and is not listed). */
  groups: string[];
  /** Container id (`TOP_CONTAINER`, a headed group's navId or a parent's navId) to its ordered rows. */
  containers: Record<string, string[]>;
  /** Hidden row keys: a page or a parent by navId, a headed group as `group:<navId>`. */
  hidden: string[];
}

const HEADED_GROUPS: ReadonlyMap<string, NavTreeGroup> = new Map(
  NAV_TREE.filter((g) => g.labelKey !== null).map((g) => [g.navId, g]),
);
const PARENTS: ReadonlyMap<string, NavTreeParent> = new Map(
  NAV_TREE.flatMap((g) => g.items.filter(isNavTreeParent).map((p) => [p.navId, p] as const)),
);

/** The canonical layout: what a person sees until they arrange the menu, and what reset returns to. */
function buildCanonicalLayout(): MenuLayout {
  const top: string[] = [];
  const containers: Record<string, string[]> = { [TOP_CONTAINER]: top };
  const groups: string[] = [];
  for (const group of NAV_TREE) {
    if (group.labelKey === null) {
      top.push(...group.items.map((n) => n.navId));
      continue;
    }
    groups.push(group.navId);
    containers[group.navId] = group.items.map((n) => n.navId);
    for (const node of group.items) {
      if (isNavTreeParent(node)) containers[node.navId] = node.children.map((c) => c.navId);
    }
  }
  return { groups, containers, hidden: [] };
}

const CANONICAL_LAYOUT: MenuLayout = buildCanonicalLayout();

/** Where the book keeps Anlagen (`assets.menu_place`, a workspace setting): Buchhaltung by default. */
export type AssetsMenuPlace = 'accounting' | 'master_data';

/** The canonical layout per place of Anlagen: under Stammdaten it is the last row, where its group stood. */
const CANONICAL: Readonly<Record<AssetsMenuPlace, MenuLayout>> = {
  accounting: CANONICAL_LAYOUT,
  master_data: {
    ...CANONICAL_LAYOUT,
    containers: {
      ...CANONICAL_LAYOUT.containers,
      accounting: CANONICAL_LAYOUT.containers.accounting.filter((id) => id !== 'assets'),
      'master-data': [...CANONICAL_LAYOUT.containers['master-data'], 'assets'],
    },
  },
};

/** Where every node lives in the canonical tree, and its index there (re-homing reads it). */
const CANONICAL_HOME: ReadonlyMap<string, { container: string; index: number }> = (() => {
  const map = new Map<string, { container: string; index: number }>();
  for (const [container, rows] of Object.entries(CANONICAL_LAYOUT.containers)) {
    rows.forEach((navId, index) => map.set(navId, { container, index }));
  }
  return map;
})();

/** A fresh copy of the canonical layout (callers may mutate what they get). */
export function canonicalMenuLayout(assets: AssetsMenuPlace = 'accounting'): MenuLayout {
  return cloneLayout(CANONICAL[assets]);
}

/** The ids a container may be: the top block, a headed group, a parent. */
export function isMenuContainer(id: string): boolean {
  return id === TOP_CONTAINER || HEADED_GROUPS.has(id) || PARENTS.has(id);
}

/** A parent navId (a container of leaves that is itself a row of a headed group). */
export function isMenuParent(id: string): boolean {
  return PARENTS.has(id);
}

/** A headed group navId. */
export function isMenuGroup(id: string): boolean {
  return HEADED_GROUPS.has(id);
}

/** A rail leaf navId (a destination the tree carries). */
function isMenuLeaf(id: string): boolean {
  return CANONICAL_HOME.has(id) && !PARENTS.has(id);
}

/** Whether `row` may live in `container` (a parent never in the top block or in another parent). */
export function canHold(container: string, row: string): boolean {
  if (!isMenuContainer(container)) return false;
  if (PARENTS.has(row)) return HEADED_GROUPS.has(container);
  return isMenuLeaf(row);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** Insert `id` into `rows` right after the nearest of `before` (searched backwards) found in `rows`. */
function insertAfterNearest(rows: string[], id: string, before: readonly string[]): void {
  let at = 0;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const pos = rows.indexOf(before[i]);
    if (pos !== -1) {
      at = pos + 1;
      break;
    }
  }
  rows.splice(at, 0, id);
}

/**
 * Validate a stored layout against the catalog. Unknown ids and duplicates are dropped (the first claim
 * wins), a parent outside a headed group is dropped, and every surface the stored layout does not
 * mention (a page a later release added, or one a corrupted value lost) goes back to its canonical
 * container right after its nearest canonical predecessor. Anything that is not an object reads as the
 * canonical layout. The result places every rail leaf and parent exactly once.
 */
export function normalizeMenuLayout(raw: unknown, assets: AssetsMenuPlace = 'accounting'): MenuLayout {
  const canonical = CANONICAL[assets];
  if (!isRecord(raw)) return cloneLayout(canonical);
  const rawContainers = isRecord(raw.containers) ? raw.containers : {};

  // Headed groups: the stored order of known ids, then any missing group after its canonical predecessor.
  const groups: string[] = [];
  for (const id of strings(raw.groups)) if (HEADED_GROUPS.has(id) && !groups.includes(id)) groups.push(id);
  canonical.groups.forEach((id, index) => {
    if (!groups.includes(id)) insertAfterNearest(groups, id, canonical.groups.slice(0, index));
  });

  // Rows: claim in a fixed order (top, the groups in their order, then the parents), first claim wins.
  const containers: Record<string, string[]> = {};
  const claimed = new Set<string>();
  for (const container of [TOP_CONTAINER, ...groups, ...PARENTS.keys()]) {
    const rows: string[] = [];
    for (const raw of strings(rawContainers[container])) {
      // assets-3: the group a person moved out of Stammdaten is the row Anlagen now, and stays where they put it.
      const id = raw === 'anlagen-group' && container !== 'master-data' ? 'assets' : raw;
      if (claimed.has(id) || !canHold(container, id)) continue;
      claimed.add(id);
      rows.push(id);
    }
    containers[container] = rows;
  }

  // Re-home every unclaimed node in canonical order, after its nearest canonical predecessor.
  for (const container of [TOP_CONTAINER, ...canonical.groups, ...PARENTS.keys()]) {
    const canonicalRows = canonical.containers[container] ?? [];
    canonicalRows.forEach((id, index) => {
      if (claimed.has(id)) return;
      insertAfterNearest(containers[container], id, canonicalRows.slice(0, index));
      claimed.add(id);
    });
  }

  // assets-3: a menu stored before Anlagen was one page. Its folded group was the row, so the group's mark is the page's
  // now, and a mark on the group's own page «Anlagen» alone would hide all the others with it.
  const oldGroup = strings(raw.hidden).includes('anlagen-group');
  const oldMenu = Object.values(rawContainers).some((rows) => strings(rows).includes('anlagen-group')) || Array.isArray(rawContainers['anlagen-group']);
  // Every page of the group hidden one by one hid all of Anlagen, so the one page stays hidden too.
  const oldPages = strings(rawContainers['anlagen-group']);
  const allHidden = oldPages.length > 0 && oldPages.every((id) => strings(raw.hidden).includes(id));
  const stored = strings(raw.hidden)
    .filter((key) => key !== 'assets' || !oldMenu || oldGroup || allHidden)
    .map((key) => (key === 'anlagen-group' ? 'assets' : key));

  const hidden: string[] = [];
  for (const key of stored) {
    const known = isGroupKey(key) ? HEADED_GROUPS.has(navIdOfKey(key)) : CANONICAL_HOME.has(key);
    if (known && !hidden.includes(key)) hidden.push(key);
  }
  return { groups, containers, hidden };
}

/** Whether a layout is the canonical tree (stored as `{}`, shown as "Standard"). */
export function isCanonicalMenuLayout(layout: MenuLayout, assets: AssetsMenuPlace = 'accounting'): boolean {
  const canonical = CANONICAL[assets];
  const same = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  return (
    layout.hidden.length === 0 &&
    same(layout.groups, canonical.groups) &&
    Object.entries(canonical.containers).every(([c, rows]) => same(layout.containers[c] ?? [], rows))
  );
}

/** The container a row (by row key) lives in under `layout` (`'groups'` for a headed group), or null. */
export function containerOf(layout: MenuLayout, key: string): string | null {
  if (isGroupKey(key)) return layout.groups.includes(navIdOfKey(key)) ? 'groups' : null;
  for (const [container, rows] of Object.entries(layout.containers)) if (rows.includes(key)) return container;
  return null;
}

function cloneLayout(layout: MenuLayout): MenuLayout {
  return {
    groups: [...layout.groups],
    containers: Object.fromEntries(Object.entries(layout.containers).map(([k, v]) => [k, [...v]])),
    hidden: [...layout.hidden],
  };
}

function listFor(layout: MenuLayout, container: string): string[] | undefined {
  return container === 'groups' ? layout.groups : layout.containers[container];
}

/** Move a row (or a headed group, by its group key) one step up or down in its own list; no wrap. */
export function moveMenuRow(layout: MenuLayout, key: string, direction: 'up' | 'down', skip: (row: string) => boolean = () => false): MenuLayout {
  const container = containerOf(layout, key);
  if (container === null) return layout;
  const next = cloneLayout(layout);
  const rows = listFor(next, container) as string[];
  const from = rows.indexOf(navIdOfKey(key));
  const step = direction === 'up' ? -1 : 1;
  // A row that is not on the person's screen keeps its place: the move steps over it to the neighbour she sees.
  let to = from + step;
  while (to >= 0 && to < rows.length && skip(rows[to]!)) to += step;
  if (from === -1 || to < 0 || to >= rows.length) return layout;
  [rows[from], rows[to]] = [rows[to], rows[from]];
  return next;
}

/** The drag commit: put row `key` where `overKey` sits in the same list (dnd-kit's arrayMove). */
export function reorderMenuRow(layout: MenuLayout, key: string, overKey: string): MenuLayout {
  const container = containerOf(layout, key);
  if (container === null || container !== containerOf(layout, overKey) || key === overKey) return layout;
  const next = cloneLayout(layout);
  const rows = listFor(next, container) as string[];
  const id = navIdOfKey(key);
  const to = rows.indexOf(navIdOfKey(overKey));
  rows.splice(rows.indexOf(id), 1);
  rows.splice(to, 0, id);
  return next;
}

/** Move a row into another container, at its end. A move the containment rules refuse is a no-op. */
export function moveMenuRowTo(layout: MenuLayout, navId: string, target: string): MenuLayout {
  const from = containerOf(layout, navId);
  if (from === null || from === 'groups' || from === target || !canHold(target, navId)) return layout;
  const next = cloneLayout(layout);
  next.containers[from] = next.containers[from].filter((id) => id !== navId);
  next.containers[target] = [...(next.containers[target] ?? []), navId];
  return next;
}

/** Hide or show a row, or a headed group by its group key. */
export function setMenuRowHidden(layout: MenuLayout, key: string, hidden: boolean): MenuLayout {
  if (layout.hidden.includes(key) === hidden) return layout;
  const next = cloneLayout(layout);
  next.hidden = hidden ? [...next.hidden, key] : next.hidden.filter((k) => k !== key);
  return next;
}

/** The containers `navId` may move to under `layout`, its current one excluded, in rail order. */
export function menuMoveTargets(layout: MenuLayout, navId: string): string[] {
  const current = containerOf(layout, navId);
  const out: string[] = [];
  for (const container of [TOP_CONTAINER, ...layout.groups]) {
    if (container !== current && canHold(container, navId)) out.push(container);
    for (const row of layout.containers[container] ?? []) {
      if (PARENTS.has(row) && row !== current && canHold(row, navId)) out.push(row);
    }
  }
  return out;
}

/** The label key of a container (the top block has none of its own: the caller names it). */
export function menuContainerLabelKey(id: string): string | null {
  return HEADED_GROUPS.get(id)?.labelKey ?? PARENTS.get(id)?.labelKey ?? null;
}

/**
 * The personal tree under `layout`: the top block first (headerless, navId `TOP_CONTAINER`), then the
 * headed groups in the person's order, each holding its rows; a parent holds its leaves. With
 * `visibleOnly`, a hidden row, a hidden parent (with its leaves) and a hidden group are left out, and
 * so are a parent and a group with nothing visible left in them (a header with no destination is a dead
 * label). The canonical layout yields the canonical rows in the canonical order.
 */
export function personalNavTree(
  layout: MenuLayout,
  { visibleOnly, scope = 'all', bookHidden = NO_ROWS }: { visibleOnly: boolean; scope?: MenuScope; bookHidden?: ReadonlySet<string> },
): NavTreeGroup[] {
  // D257: the book's switched-off areas, then D210's compact scope, then the person's own hidden rows. Each
  // layer only hides more: nothing the person sets shows a row the book left out.
  const hidden = new Set([...layout.hidden, ...menuHiddenRows(bookHidden, scope)]);
  const skip = (id: string): boolean => visibleOnly && hidden.has(id);
  const rows = (container: string): NavTreeNode[] => {
    const out: NavTreeNode[] = [];
    for (const id of layout.containers[container] ?? []) {
      if (skip(id)) continue;
      const parent = PARENTS.get(id);
      if (parent === undefined) {
        out.push(leaf(id));
        continue;
      }
      const children = (layout.containers[id] ?? []).filter((c) => !skip(c)).map(leaf);
      if (visibleOnly && children.length === 0) continue;
      out.push({ navId: parent.navId, labelKey: parent.labelKey, icon: parent.icon, children });
    }
    return out;
  };
  const out: NavTreeGroup[] = [{ navId: TOP_CONTAINER, labelKey: null, items: rows(TOP_CONTAINER) }];
  for (const id of layout.groups) {
    const group = HEADED_GROUPS.get(id);
    if (group === undefined || skip(groupKey(id))) continue;
    const items = rows(id);
    if (visibleOnly && items.length === 0) continue;
    out.push({ navId: id, labelKey: group.labelKey, items });
  }
  return out;
}

/** The glyph a headed group wears under the `icon_14` header style (D178 point 17; the default since
 *  D201, so every menu row, group headers included, carries an icon). Since the menu icons pick (owner,
 *  option B, 22.11.2026) a group shows its area and never a page's glyph: the folded rail sets the group
 *  icons beside favourite pages with no words, so a shared glyph was ambiguous. One exception by the
 *  owner's word: Buchhaltung and its Journal wear the same open book. `nav-icons-unique.test.ts`. */
export const GROUP_ICON: Readonly<Record<string, NavIconName>> = {
  projects: 'projects',
  'master-data': 'masterData',
  sales: 'sales',
  purchasing: 'purchasing',
  bank: 'bank',
  accounting: 'journal',
};

// --- 5. One active row for the whole rail (D178 point 16) ----------------------------------------

/** Which copy of a pinned page lights (the `nav.active_rule` preference). */
export type ActiveRule = 'favourite' | 'tree' | 'both_soft';

/** The rail's ONE answer to "which row is the open page". */
export interface RailActive {
  /** The favourite row carrying the pill and `aria-current`, or null. */
  favouriteNavId: string | null;
  /** The tree leaf carrying the pill and `aria-current`, or null. */
  treeNavId: string | null;
  /** `both_soft`: the tree leaf drawn in accent ink with no fill and NO `aria-current`, or null. */
  treeSoftNavId: string | null;
  /** The collapsible ancestors to open so the lit tree row (or the soft one) is on screen. */
  expand: Set<string>;
}

/** The pages without a menu row that open from one (assets-3): Anlagen is one page, its views and setup keep their routes. */
export const OPENED_FROM: Readonly<Record<string, string>> = {
  '/asset-categories': '/assets',
  '/depreciation': '/assets',
  '/asset-locations': '/assets',
  '/depreciation-runs': '/assets',
  '/asset-reconciliation': '/assets',
  '/asset-maintenance': '/assets',
};

/**
 * Decide, once per render of the rail, which element carries `aria-current="page"`. Never two: the
 * lane and the tree read this answer instead of each matching the URL on their own (the D178 defect).
 *
 * `favourites` are the favourites ON SCREEN (none while the Favoriten section is folded), `rail` the
 * visible personal tree (none while the Menü section is folded). When the rule names a copy that is
 * not on screen, the other copy lights; when neither is, nothing does (a hidden, unpinned page opened
 * from the palette has no row to light).
 */
export function resolveRailActive(input: {
  pathname: string;
  favourites: readonly { navId: string; path: string }[];
  rail: readonly NavGroup[];
  rule: ActiveRule;
}): RailActive {
  const { pathname, favourites, rail, rule } = input;
  // assets-3: a page that opens from another page's row lights that row, unless it has one of its own (a favourite).
  const opener = OPENED_FROM[pathname];
  if (opener !== undefined) {
    const own = resolveRailActive({ ...input, pathname: `${pathname}/` });
    return own.favouriteNavId !== null || own.treeNavId !== null ? own : resolveRailActive({ ...input, pathname: opener });
  }
  let favourite: { navId: string; length: number } | null = null;
  for (const f of favourites) {
    if (leafOwnsPath(f.path, pathname) && (favourite === null || f.path.length > favourite.length)) {
      favourite = { navId: f.navId, length: f.path.length };
    }
  }
  const tree = resolveActiveIn(rail, pathname);
  const none: RailActive = { favouriteNavId: null, treeNavId: null, treeSoftNavId: null, expand: new Set() };
  if (favourite === null && tree.leafNavId === null) {
    // D201: an open overview opens its own node in the tree (its header carries the mark, NavTree).
    const areaId = areaNavIdOf(pathname);
    const area = areaId === null ? null : findAreaIn(rail, areaId);
    return area === null ? none : { ...none, expand: area.ancestors };
  }
  if (favourite === null) return { ...none, treeNavId: tree.leafNavId, expand: tree.ancestors };
  if (tree.leafNavId === null) return { ...none, favouriteNavId: favourite.navId };
  if (rule === 'tree') return { ...none, treeNavId: tree.leafNavId, expand: tree.ancestors };
  if (rule === 'both_soft') {
    return { ...none, favouriteNavId: favourite.navId, treeSoftNavId: tree.leafNavId, expand: tree.ancestors };
  }
  return { ...none, favouriteNavId: favourite.navId };
}

// --- 6. One open group, and where the open page is when its row is folded away (D178, judge round 1) --

/**
 * ONE OPEN GROUP AT A TIME (D135's accordion, now held at render under every active rule). Of the
 * top-level headed groups, `topLevel` in the person's order, at most one is open:
 *   1. the group holding the lit (or soft) tree row (`autoExpand`), unless the person closed it;
 *   2. else the first group the person opened.
 * Before this, a group opened by hand stayed open beside the lit row's group (Verkauf and Buchhaltung
 * together under the `tree` rule), and the rail scrolled at 1440x900.
 */
export function resolveOpenTopGroup(
  topLevel: readonly string[],
  overrides: Readonly<Record<string, boolean>>,
  autoExpand: ReadonlySet<string>,
): string | null {
  for (const id of topLevel) if (autoExpand.has(id) && overrides[id] !== false) return id;
  for (const id of topLevel) if (overrides[id] === true) return id;
  return null;
}

/** The section header that stands in for the open page when its row is folded away. */
export type RailLocation = 'favourites' | 'menu' | null;

/**
 * EXACTLY ONE `aria-current` (D178 point 16, judge round 1 M4). `active` is the answer for what is on
 * screen; `unfolded` the answer had neither section been folded. When nothing on screen lights but a
 * folded section holds the page's row, that section's header carries `aria-current="location"` and the
 * accent ink: folding Favoriten and Menü no longer leaves the person with no trace of where they are.
 */
export function resolveSectionLocation(active: RailActive, unfolded: RailActive): RailLocation {
  if (active.favouriteNavId !== null || active.treeNavId !== null) return null;
  if (unfolded.favouriteNavId !== null) return 'favourites';
  if (unfolded.treeNavId !== null) return 'menu';
  return null;
}

// --- 7. Editing the menu (D260 point 5) ----------------------------------------------------------------

/** The area each row belongs to: an area's rows (`AREA_ROWS`) and the leaves of an area's parent. */
const AREA_OF_ROW: ReadonlyMap<string, BookArea> = (() => {
  const map = new Map<string, BookArea>();
  for (const area of BOOK_AREAS) {
    for (const row of AREA_ROWS[area]) {
      map.set(row, area);
      for (const child of PARENTS.get(row)?.children ?? []) map.set(child.navId, area);
    }
  }
  return map;
})();

/** D260: the book area a menu row belongs to (a page under an area's parent counts as the area's), or null for core. */
export function areaOfRow(navId: string): BookArea | null {
  return AREA_OF_ROW.get(navId) ?? null;
}

/** D260: the PAGES of an area (an area parent's leaves in its place), canonical order. */
export function areaPages(area: BookArea): string[] {
  return AREA_ROWS[area].flatMap((row) => {
    const parent = PARENTS.get(row);
    return parent === undefined ? [row] : parent.children.map((c) => c.navId);
  });
}

/** D260: the leaves a headed group holds under `layout`: its own pages and the pages of its parents. */
export function groupLeaves(layout: MenuLayout, group: string): string[] {
  return (layout.containers[group] ?? []).flatMap((row) => (PARENTS.has(row) ? (layout.containers[row] ?? []) : [row]));
}

/**
 * D260: the routed pages with no menu row that "Seite hinzufügen" may still offer: they become favourites. The
 * first-run door is not a page of an open book, so it is never offered.
 */
/**
 * A46 K2 (US-A46.22, D278; code critic F2): the Konzern pages exist only for a company of a group. They are never a
 * menu candidate, and the palette offers them only when the open company is a group seat (`ic_vat_map_list` answers
 * `seat`), so a book outside a group shows no group word anywhere.
 */
export const GROUP_SEAT_ONLY: ReadonlySet<string> = new Set(['konzern', 'konzern-settings']);
export const GROUP_SEAT_PATHS: ReadonlySet<string> = new Set(['/konzern', '/konzern-einstellungen']);

export const ADDABLE_OFF_RAIL: readonly string[] = [...OFF_RAIL].filter((id) => id !== 'first-run' && !GROUP_SEAT_ONLY.has(id) && SURFACE_BY_ID.has(id));

/** How a page joins the menu from "Seite hinzufügen": shown again, its area switched on, moved, or made a favourite. */
export type MenuAddKind = 'hidden' | 'area' | 'move' | 'favourite';

export interface MenuAddCandidate {
  navId: string;
  kind: MenuAddKind;
  /** The area switched on with it (`kind = area`). */
  area?: BookArea;
  /** The headed group it lives in today, or null (the top block or no menu row). */
  group: string | null;
}

/** The headed group a leaf lives in under `layout` (through its parent), or null. */
function groupOfLeaf(layout: MenuLayout, navId: string): string | null {
  const container = containerOf(layout, navId);
  if (container === null || container === 'groups' || container === TOP_CONTAINER) return null;
  if (HEADED_GROUPS.has(container)) return container;
  return containerOf(layout, container);
}

/** Whether the person's layer shows a leaf (its own row, its parent and its group), the book's areas aside. */
function personShows(layout: MenuLayout, navId: string): boolean {
  const hidden = new Set(layout.hidden);
  if (hidden.has(navId)) return false;
  const container = containerOf(layout, navId);
  if (container !== null && PARENTS.has(container) && hidden.has(container)) return false;
  const group = groupOfLeaf(layout, navId);
  return group === null || !hidden.has(groupKey(group));
}

/**
 * D260 "Seite hinzufügen": every page the search may offer for `target` (a headed group's navId, or `favourites`).
 * For a group: a hidden page (shown again there), a page of a switched-off area (the area goes on), a page with no
 * menu row or one the compact menu leaves out (a favourite), and a page shown in another group (moved here). For
 * Favoriten: every page not pinned yet. Pages already shown in the group, and rows the book hides for a reason
 * other than an area (the Einrichten row), are left out. Ordered: hidden, area, favourite, move. A page this person
 * cannot open (`locked`, start-1) is never offered.
 */
export function menuAddCandidates(
  layout: MenuLayout,
  {
    target,
    areasOn,
    favourites,
    scope = 'all',
    bookHidden = NO_ROWS,
    locked = NO_ROWS,
  }: { target: string; areasOn: ReadonlySet<BookArea>; favourites: readonly string[]; scope?: MenuScope; bookHidden?: ReadonlySet<string>; locked?: ReadonlySet<string> },
): MenuAddCandidate[] {
  const opens = (id: string): boolean => !locked.has(id);
  const leaves = [...(layout.containers[TOP_CONTAINER] ?? []), ...layout.groups.flatMap((g) => groupLeaves(layout, g))].filter(opens);
  const offRail = ADDABLE_OFF_RAIL.filter(opens);
  const pinned = new Set(favourites);
  if (target === 'favourites') {
    return [...leaves, ...offRail]
      .filter((id) => !pinned.has(id) && !(areaOfRow(id) === null && bookHidden.has(id)))
      .map((navId) => ({ navId, kind: 'favourite' as const, group: groupOfLeaf(layout, navId) }));
  }
  const out: Record<MenuAddKind, MenuAddCandidate[]> = { hidden: [], area: [], favourite: [], move: [] };
  for (const navId of leaves) {
    const group = groupOfLeaf(layout, navId);
    const area = areaOfRow(navId);
    if (area !== null && !areasOn.has(area)) {
      out.area.push({ navId, kind: 'area', area, group });
      continue;
    }
    if (area === null && bookHidden.has(navId)) continue;
    if (scope === 'compact' && COMPACT_HIDDEN.has(navId)) {
      if (!pinned.has(navId)) out.favourite.push({ navId, kind: 'favourite', group });
      continue;
    }
    if (!personShows(layout, navId)) out.hidden.push({ navId, kind: 'hidden', group });
    else if (group !== target) out.move.push({ navId, kind: 'move', group });
  }
  for (const navId of offRail) if (!pinned.has(navId)) out.favourite.push({ navId, kind: 'favourite', group: null });
  return [...out.hidden, ...out.area, ...out.favourite, ...out.move];
}

/**
 * D260: put a page into headed group `group` and make sure the person's layer shows it there: the page shown again,
 * moved into the group when it lives elsewhere (a page under a parent of the group stays under it, the parent
 * shown), and the group itself shown. The book's areas are not the layout's business (the caller switches one on).
 */
export function addPageToGroup(layout: MenuLayout, navId: string, group: string): MenuLayout {
  let next = setMenuRowHidden(layout, navId, false);
  const container = containerOf(next, navId);
  const underGroup = container === group || (container !== null && PARENTS.has(container) && containerOf(next, container) === group);
  if (!underGroup) next = moveMenuRowTo(next, navId, group);
  else if (container !== group && container !== null) next = setMenuRowHidden(next, container, false);
  return setMenuRowHidden(next, groupKey(group), false);
}
