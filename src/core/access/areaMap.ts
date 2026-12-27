/**
 * D281 `id-area-map`, `exp-every-file`, `ein-requisition` (owner, 17.12.2026): THE AREA MAP, KEYED BY ACTION.
 *
 * A24 US-A24.29 plans a role editor that reads as a ladder per area (keine, lesen, bearbeiten, freigeben,
 * exportieren, verwalten). Its first plan keyed the ladder by capability, and a capability is too coarse to carry it:
 * `manage_master_data` alone covers contacts, items, stock, purchasing and the own bank accounts, so a ladder read off
 * the right cannot tell Einkauf from Kontakte, nor writing a requisition from approving it. This map answers, for
 * every verb, its AREA and its RUNG, so the ladder (and every later reader: the action IDs, the matrix view, an
 * access report) reads the single action.
 *
 * The rules, in order, so the map can be argued with:
 *  1. `RUNG_OVERRIDES` names a verb's rung where a name says too little.
 *  2. Every action that makes a file (an export, a PDF, a render, a print, a hand-off, a backup) is `exportieren`,
 *     reading on screen stays `lesen` (`exp-every-file`): the rung separates files, not data.
 *  3. A verb that needs a money right (`post`, `pay`, `issue`, `unlock_period`, `vat_file`) is `freigeben`, a read too: no rung
 *     below it ever holds a money right (the paper check of US-A24.29).
 *  4. Any other read is `lesen`.
 *  5. A write whose name approves, releases or rejects is `freigeben`: approving a requisition sits on «freigeben»,
 *     never beside writing one (`ein-requisition`).
 *  6. An act that administers who may do what or how the book behaves (members, roles, settings, the agent dial) is
 *     `verwalten`.
 *  7. Every other write is `bearbeiten`.
 *
 * WHAT THIS CHANGES TODAY: nothing a person can feel. The map is data; the capability gate (`actionCapabilities.ts`)
 * still decides every call. It takes effect when the ladder of US-A24.29 lands and a role holds a rung without the
 * one above (the row's own default: "wirkt erst, wenn eine Rolle lesen ohne exportieren hat").
 */

/** The rungs, lowest first (US-A24.29; `keine` is the absence of every rung). */
export const ACTION_RUNGS = ['lesen', 'bearbeiten', 'freigeben', 'exportieren', 'verwalten'] as const;
export type ActionRung = (typeof ACTION_RUNGS)[number];

/** The areas a verb can belong to. `allgemein` holds what belongs to no single area (search, the brief). */
export const ACTION_AREAS = [
  'einkauf',
  'kontakte',
  'artikel',
  'lager',
  'kreditoren',
  'bank',
  'verkauf',
  'kasse',
  'personal',
  'projekte',
  'anlagen',
  'mwst',
  'buchhaltung',
  'belege',
  'umzug',
  'verwaltung',
  'allgemein',
] as const;
export type ActionArea = (typeof ACTION_AREAS)[number];

/**
 * Area by a word of the verb's name, the FIRST matching row winning, so the specific words come before the general
 * ones (`payment_batch` is Kreditoren before `payment` alone; `vendor_bill` before `vendor`).
 */
const AREA_WORDS: ReadonlyArray<readonly [ActionArea, readonly string[]]> = [
  ['umzug', ['migration', 'implementation', 'opening_import', 'bexio', 'abacus']],
  ['einkauf', ['po', 'purchase', 'purchasing', 'requisition', 'requisitions', 'procurement', 'supplier', 'goods', 'landed', 'reorder']],
  ['kreditoren', ['vendor', 'bill', 'bills', 'pain001', 'creditor', 'batch', 'payment_batch']],
  ['kontakte', ['contact', 'contacts', 'lead', 'leads', 'portal']],
  ['lager', ['inventory', 'stock', 'warehouse', 'location', 'lot', 'serial', 'stocktake', 'bin']],
  ['artikel', ['item', 'items', 'price', 'prices', 'shop', 'product', 'products']],
  ['bank', ['bank', 'ebics', 'camt', 'settlement', 'match', 'qr', 'blink', 'statement_gap', 'payment', 'payments', 'incoming', 'reconciliation', 'pain002', 'payable']],
  ['kasse', ['cash', 'pos', 'till', 'evv']],
  ['personal', ['payroll', 'wage', 'hr', 'expense', 'spesen', 'time', 'absence', 'employee', 'people', 'holiday']],
  ['projekte', ['project', 'projects', 'costing', 'billing', 'retainer', 'tasks', 'task', 'rate_card']],
  ['anlagen', ['asset', 'assets', 'depreciation']],
  ['mwst', ['vat', 'tax', 'ech0217']],
  ['verkauf', ['invoice', 'invoices', 'quote', 'quotes', 'credit_note', 'sales', 'delivery', 'dunning', 'document', 'ebill', 'deals', 'deal', 'pipeline', 'pipelines', 'recurring', 'customer', 'forecast', 'offer', 'documents', 'draft', 'dispatch', 'dispatches']],
  ['belege', ['files', 'file', 'folders', 'folder', 'sign', 'mail', 'beleg', 'belegeingang', 'receipt', 'voice', 'capture', 'captures']],
  ['verwaltung', ['member', 'members', 'role', 'roles', 'invite', 'token', 'settings', 'config', 'forms', 'prefs', 'plugin', 'automation', 'agent', 'env', 'workspace', 'backup', 'company', 'notifications', 'hausbuch', 'releases', 'whats', 'egress', 'sync', 'runtime', 'dashboard', 'access', 'field', 'saved_view', 'saved_views', 'drafted', 'api', 'tool', 'diagnostics', 'feedback', 'workspaces', 'onboarding', 'setup', 'testmandant', 'plugins', 'automations', 'permission']],
  ['buchhaltung', ['entry', 'entries', 'journal', 'account', 'accounts', 'period', 'year', 'accrual', 'provision', 'gl', 'fx', 'ledger', 'balance', 'trial', 'income', 'close', 'checklist', 'cost', 'export_statements', 'audit', 'liquidity', 'reports', 'report', 'general', 'aging', 'month', 'autobook', 'review', 'exchange', 'rate', 'opening', 'statement', 'write_off', 'number']],
];

/** Verbs whose rung the name does not tell. */
export const RUNG_OVERRIDES: Readonly<Record<string, ActionRung>> = {
  // `ein-requisition`: approving a requisition is «freigeben», not the same group as writing one.
  requisition_approve: 'freigeben',
  requisition_reject: 'freigeben',
  // A check that reads, despite its name.
  migration_export_check: 'lesen',
  // Files that are made without the word export or render in the verb's name.
  payroll_slip_file: 'exportieren',
  evv_file: 'exportieren',
  create_backup: 'exportieren',
  get_dunning_pdf: 'exportieren',
  pos_receipt_reprint: 'exportieren',
  // A payment file is the payment itself: a money act, «freigeben» (it needs `pay`). The salary payment file too.
  generate_pain001: 'freigeben',
  wage_file_upload: 'freigeben',
  // A document handed to a customer or supplier is a file leaving the book (`exp-every-file`: «Übergabe»).
  send_invoice: 'exportieren',
  po_send: 'exportieren',
};

/** The words that mark a verb that makes a file (`exp-every-file`). */
const FILE_WORDS: ReadonlySet<string> = new Set(['export', 'render', 'pdf', 'print', 'reprint', 'handoff']);
/** The words that mark an approval. */
const APPROVAL_WORDS: ReadonlySet<string> = new Set(['approve', 'approval', 'release', 'reject']);
/** The money and statutory rights no rung below «freigeben» may hold (`vat_file`: what is told to the ESTV). */
export const MONEY_CAPABILITIES: ReadonlySet<string> = new Set(['post', 'pay', 'issue', 'unlock_period', 'vat_file']);
/** The rights that administer the book. */
const ADMIN_CAPABILITIES: ReadonlySet<string> = new Set(['manage_settings', 'manage_members', 'manage_agent_dial', 'manage_automations', 'landscape.manage', 'landscape.retain_secrets']);

function wordsOf(verb: string): string[] {
  return verb.split('_').filter((w) => w.length > 0);
}

/** The area of a verb, from the words of its name. */
export function actionAreaOf(verb: string): ActionArea {
  const words = wordsOf(verb);
  const joined = `_${verb}_`;
  for (const [area, keys] of AREA_WORDS) {
    for (const k of keys) {
      if (k.includes('_') ? joined.includes(`_${k}_`) : words.includes(k)) return area;
    }
  }
  return 'allgemein';
}

/** The rung of a verb, from its name, its kind (`read` or a write kind) and the capabilities it needs. */
export function actionRungOf(verb: string, kind: string, capabilities: readonly string[]): ActionRung {
  const override = RUNG_OVERRIDES[verb];
  if (override !== undefined) return override;
  const words = wordsOf(verb);
  if (words.some((w) => FILE_WORDS.has(w))) return 'exportieren';
  if (capabilities.some((c) => MONEY_CAPABILITIES.has(c))) return 'freigeben';
  if (kind === 'read') return 'lesen';
  if (words.some((w) => APPROVAL_WORDS.has(w))) return 'freigeben';
  if (capabilities.some((c) => ADMIN_CAPABILITIES.has(c))) return 'verwalten';
  return 'bearbeiten';
}

/** One verb's place on the map. */
export interface ActionPlace {
  readonly area: ActionArea;
  readonly rung: ActionRung;
}

/** A verb's area and rung. */
export function actionPlaceOf(verb: string, kind: string, capabilities: readonly string[]): ActionPlace {
  return { area: actionAreaOf(verb), rung: actionRungOf(verb, kind, capabilities) };
}
