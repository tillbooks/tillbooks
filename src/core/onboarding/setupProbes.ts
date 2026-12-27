/**
 * THE EINRICHTEN HUB'S PROBES: one read per catalog step that answers what the BOOKS show, never where a person
 * clicked. A customer created inline in the invoice editor ticks "Kontakte" with no hub involved; that is the whole
 * point (the `firstStepsOf` rule of `./progress.ts`, extended to every step).
 *
 * A probe answers evidence (a count, a value, a date) when the step is done, or null. A step whose only truth is
 * TILL's default (`hasDefault`), or that is a question, or that TILL cannot do, names its literal reason in
 * `PROBE_FREE_STEPS` instead; `test/onboarding/setup-status.test.mjs` asserts every catalog step is in exactly one
 * of the two lists.
 *
 * §H-TENANT: every query names `ctx.workspaceId`. Read-only.
 */

import type { WorkspaceContext } from '../context.js';
import { OPENING_KEY_PREFIX } from '../ledger/openingBalances.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { KMU_CORE_SEED } from '../accounts/kmuSeed.js';
import { DUNNING_LEVELS } from '../dunning/config.js';
import { formatDocumentNumber, nextDocumentValue } from '../sales/documentNumbering.js';
import { storedTermsRule } from '../setup/paymentTerms.js';
import { bookThisYear } from '../time/day.js';
import { isSound, isWayBack, storedBackups } from '../data/portability.js';

export interface SetupEvidence {
  readonly count?: number;
  readonly value?: string;
  /** An ISO date or date-time. */
  readonly at?: string;
}

/** A legal form as people write it; the book holds the short code. */
const LEGAL_FORM_WORDS: Readonly<Record<string, string>> = { einzelfirma: 'Einzelfirma', gmbh: 'GmbH', ag: 'AG', genossenschaft: 'Genossenschaft', verein: 'Verein', stiftung: 'Stiftung' };

type Probe = (ctx: WorkspaceContext) => SetupEvidence | null;

function count(ctx: WorkspaceContext, sql: string): number {
  // `@now` is the workspace clock, for the probes that count only what is still live (an unexpired invite).
  const params: Record<string, string> = { ws: ctx.workspaceId };
  if (sql.includes('@now')) params.now = ctx.clock.now();
  const row = ctx.store.db.prepare(sql).get(params) as { n: number } | undefined;
  return row?.n ?? 0;
}

function counted(ctx: WorkspaceContext, sql: string): SetupEvidence | null {
  const n = count(ctx, sql);
  return n > 0 ? { count: n } : null;
}

/**
 * The people of a book for T1/T2 (critic S2): members who accepted, plus invitations still live (not accepted, not
 * expired; a revoke expires them), each address once. A pending member row is the invitation's twin, so it is never
 * counted beside it, and a revoked or lapsed invitation counts for nothing.
 */
function peopleSql(roleFilter: string): string {
  return `SELECT (SELECT COUNT(*) FROM workspace_member WHERE workspace_id = @ws AND accepted_at IS NOT NULL ${roleFilter})
               + (SELECT COUNT(DISTINCT lower(email)) FROM invite
                   WHERE workspace_id = @ws AND accepted_at IS NULL AND expires_at >= @now ${roleFilter}) AS n`;
}


interface WorkspaceRow {
  name: string;
  legal_form: string | null;
  uid: string | null;
  creditor_address: string | null;
  creditor_iban: string | null;
  vat_method: string | null;
  vat_registered: number;
  base_currency: string;
  fiscal_year_start: string | number | null;
  default_payment_terms_days: number | null;
  default_payment_terms_rule: string | null;
  promoted_at: string | null;
}

function workspaceRow(ctx: WorkspaceContext): WorkspaceRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT name, legal_form, uid, creditor_address, creditor_iban, vat_method, vat_registered, base_currency,
              fiscal_year_start, default_payment_terms_days, default_payment_terms_rule, promoted_at
         FROM workspace WHERE id = ?`,
    )
    .get(ctx.workspaceId) as WorkspaceRow | undefined;
}

function addressInWords(json: string | null): string | null {
  if (json === null || json === '') return null;
  try {
    const a = JSON.parse(json) as { street?: string; buildingNo?: string; zip?: string; town?: string };
    if (typeof a.street !== 'string' || typeof a.town !== 'string') return null;
    return `${a.street}${a.buildingNo ? ` ${a.buildingNo}` : ''}, ${a.zip ?? ''} ${a.town}`.replace(/\s+/g, ' ').trim();
  } catch {
    return null;
  }
}

/**
 * The fiscal years holding a STANDING opening entry (A04's `liveOpeningYears` contract): posted, `source =
 * 'import'`, keyed `opening-balances:<year>:...`, and live by the shared reversal walk. A reversed opening is NOT
 * done (a storno cancels it); a reversal reversed again stands again. The same predicate A04's write guard uses,
 * so the hub never ticks an Eröffnungsbilanz the ledger no longer carries.
 */
function liveOpeningYears(ctx: WorkspaceContext): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, idempotency_key AS key FROM journal_entry
        WHERE workspace_id = ? AND status = 'posted' AND source = 'import' AND idempotency_key LIKE ?`,
    )
    .all(ctx.workspaceId, `${OPENING_KEY_PREFIX}:%`) as { id: string; key: string }[];
  const years = new Set<string>();
  for (const row of rows) {
    const year = /^[^:]+:(\d{4}):/.exec(row.key)?.[1];
    if (year !== undefined && !years.has(year) && isLiveNow(ctx, row.id)) years.add(year);
  }
  return [...years].sort();
}

function openingEvidence(ctx: WorkspaceContext): SetupEvidence | null {
  const years = liveOpeningYears(ctx);
  const last = years[years.length - 1];
  return last === undefined ? null : { count: years.length, value: last };
}

/** The steps a probe reads, keyed by step id. */
export const SETUP_PROBES: Readonly<Record<string, Probe>> = {
  // Datenübernahme
  M1: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM migration_plan WHERE workspace_id = @ws`) ?? counted(ctx, `SELECT COUNT(*) AS n FROM implementation_project WHERE workspace_id = @ws`),
  M2: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM migration_extraction_manifest WHERE workspace_id = @ws`),
  M3: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM migration_source_file WHERE workspace_id = @ws AND superseded_by_file_id IS NULL`),
  M4: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM migration_map WHERE workspace_id = @ws`),
  M5: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM migration_step WHERE workspace_id = @ws AND status = 'committed' AND data_class NOT IN ('open_items_ar', 'open_items_ap')`),
  M6: openingEvidence,
  M7: (ctx) =>
    counted(
      ctx,
      `SELECT (SELECT COUNT(*) FROM document WHERE workspace_id = @ws AND origin = 'migrated')
            + (SELECT COUNT(*) FROM vendor_bill WHERE workspace_id = @ws AND origin = 'migrated') AS n`,
    ),
  M8: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM gl_archive_entry WHERE workspace_id = @ws`),
  M9: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM migration_approval WHERE workspace_id = @ws`),

  // Firma
  F2: (ctx) => {
    const words = addressInWords(workspaceRow(ctx)?.creditor_address ?? null);
    return words === null ? null : { value: words };
  },
  F3: (ctx) => {
    const w = workspaceRow(ctx);
    if (w === undefined || w.legal_form === null || w.legal_form === '' || w.uid === null || w.uid === '') return null;
    return { value: `${LEGAL_FORM_WORDS[w.legal_form] ?? w.legal_form} · ${w.uid}` };
  },
  F4: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM document_template WHERE workspace_id = @ws AND archived = 0 AND footer_i18n IS NOT NULL`),

  // Verkauf
  V1: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM contact WHERE workspace_id = @ws AND archived = 0`),
  V2: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM item WHERE workspace_id = @ws AND archived = 0`),
  V3: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM price_list WHERE workspace_id = @ws`),
  V4: (ctx) => {
    const iban = workspaceRow(ctx)?.creditor_iban ?? null;
    return iban === null || iban === '' ? null : { value: iban };
  },
  V5: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM document_template WHERE workspace_id = @ws AND archived = 0 AND is_default = 1`),
  V7: (ctx) => {
    const days = workspaceRow(ctx)?.default_payment_terms_days ?? null;
    // The rule only when it is not plain days (A00 §12), so a book without one reads as before.
    const rule = storedTermsRule(workspaceRow(ctx)?.default_payment_terms_rule);
    return days === null ? null : { count: days, ...(rule === null ? {} : { value: rule }) };
  },
  V9: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM dunning_config WHERE workspace_id = @ws`),
  V10: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM document WHERE workspace_id = @ws AND type = 'quote'`),
  V11: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM recurring_schedule WHERE workspace_id = @ws`),
  V12: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM ebill_config WHERE workspace_id = @ws AND biller_pid IS NOT NULL`),

  // Bank und Zahlungen
  Z1: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM bank_account WHERE workspace_id = @ws AND archived = 0`),
  Z2: (ctx) => {
    const row = ctx.store.db
      .prepare(`SELECT COUNT(*) AS n, MAX(to_date) AS last FROM bank_statement WHERE workspace_id = ?`)
      .get(ctx.workspaceId) as { n: number; last: string | null };
    return row.n > 0 ? { count: row.n, ...(row.last !== null ? { at: row.last } : {}) } : null;
  },
  // Critic S3: only a connection that is active now; a retired (or blocked) one once activated is no bank feed.
  Z3: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM ebics_connection WHERE workspace_id = @ws AND state = 'active' AND activated_at IS NOT NULL`),
  Z5: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM vendor_bill WHERE workspace_id = @ws`),
  Z6: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM payment_batch WHERE workspace_id = @ws`),
  Z7: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM cash_register WHERE workspace_id = @ws AND archived = 0`),

  // Betrieb
  E1: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = @ws`),
  E2: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = @ws`),
  E3: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM purchase_order WHERE workspace_id = @ws`),
  E4: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM project WHERE workspace_id = @ws AND is_template = 0`),
  E5: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM employee WHERE workspace_id = @ws AND archived = 0`),
  E6: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM shop_channel WHERE workspace_id = @ws AND disconnected_at IS NULL`),
  E7: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM mail_account WHERE workspace_id = @ws AND enabled = 1`),

  // Buchhaltung
  B1: (ctx) => {
    const start = workspaceRow(ctx)?.fiscal_year_start ?? null;
    return start === null ? null : { value: String(start) };
  },
  B2: (ctx) => {
    const cur = workspaceRow(ctx)?.base_currency ?? null;
    return cur === null ? null : { value: cur };
  },
  B3: (ctx) => {
    const n = count(ctx, `SELECT COUNT(*) AS n FROM account WHERE workspace_id = @ws`);
    if (n === 0) return null;
    // `kmu` when the book carries every account of the KMU core seed, so the hub can say "KMU-Kontenplan".
    const numbers = KMU_CORE_SEED.map((a) => a.number);
    const held = ctx.store.db
      .prepare(`SELECT COUNT(DISTINCT number) AS n FROM account WHERE workspace_id = ? AND number IN (${numbers.map(() => '?').join(',')})`)
      .get(ctx.workspaceId, ...numbers) as { n: number };
    return held.n === numbers.length ? { count: n, value: 'kmu' } : { count: n };
  },
  B4: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM cost_center WHERE workspace_id = @ws AND archived = 0`),
  B5: openingEvidence,
  B6: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM exchange_rate WHERE workspace_id = @ws`),
  B8: (ctx) => {
    const w = workspaceRow(ctx);
    if (w === undefined || w.vat_registered !== 1 || w.vat_method === null || w.vat_method === 'none') return null;
    return { value: w.vat_method };
  },
  B9: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM tax_code WHERE workspace_id = @ws AND active = 1`),
  B10: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM asset WHERE workspace_id = @ws`),
  B11: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM checklist_run WHERE workspace_id = @ws`),

  // Team und Agent
  // Everyone besides the owner seats (the first access call bootstraps more than one owner row, so "more than one"
  // was never "a second person").
  T1: (ctx) => counted(ctx, peopleSql(`AND role != 'owner'`)),
  T2: (ctx) => counted(ctx, peopleSql(`AND role = 'treuhaender'`)),
  T3: (ctx) => {
    const row = ctx.store.db
      .prepare(`SELECT MIN(started_at) AS first FROM agent_session WHERE workspace_id = ?`)
      .get(ctx.workspaceId) as { first: string | null };
    return row.first === null ? null : { at: row.first };
  },
  T4: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM agent_dial WHERE workspace_id = @ws`),
  T5: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM hausbuch_note WHERE workspace_id = @ws AND status = 'active'`),
  T6: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM settlement_source WHERE workspace_id = @ws`),

  // Sicherheit und Daten
  // Both hold only while the file is still there: a row alone saves nothing (G04 §0d item 6).
  S1: (ctx) => {
    const sound = storedBackups(ctx.store.db, ctx.workspaceId).filter(isSound);
    const [newest] = sound;
    return newest === undefined ? null : { count: sound.length, at: newest.created_at };
  },
  S2: (ctx) => {
    const checked = storedBackups(ctx.store.db, ctx.workspaceId).flatMap((b) => (isWayBack(b) && b.check_result === 'intact' && b.checked_at !== null ? [b.checked_at] : []));
    return checked.length === 0 ? null : { at: checked.sort().at(-1) as string };
  },

  // Go-live
  G2: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM migration_plan WHERE workspace_id = @ws AND testmandant_workspace_id IS NOT NULL`),
  G3: (ctx) => {
    const at = workspaceRow(ctx)?.promoted_at ?? null;
    return at === null ? null : { at };
  },
  G4: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM parallel_run_check WHERE workspace_id = @ws`),
  G5: (ctx) => counted(ctx, `SELECT COUNT(*) AS n FROM implementation_signoff WHERE workspace_id = @ws AND voided_at IS NULL`),
};

/**
 * The steps no probe reads, each with its literal reason. `default`: TILL's default is the truth (a person
 * preference, a learned behaviour, a setting another capability owns). `question`: the answer is a setting.
 * `derived`: computed from other steps. `unavailable`: TILL cannot do or record it today.
 */
export const PROBE_FREE_STEPS: Readonly<Record<string, 'default' | 'question' | 'derived' | 'unavailable'>> = {
  F1: 'default',
  F5: 'default',
  V6: 'default',
  V8: 'unavailable',
  Z4: 'default',
  Z8: 'default',
  B7: 'question',
  S3: 'default',
  S4: 'default',
  G1: 'derived',
};

/**
 * What TILL's default IS, for a step that stands on it (state `default`): a person reads "R-2026-0001" or "3 Stufen"
 * rather than the word "Standard". The step stays `default`; this only names the value. Read-only, §H-TENANT.
 */
export const SETUP_DEFAULT_VALUES: Readonly<Record<string, Probe>> = {
  V6: (ctx) => {
    const year = bookThisYear(ctx);
    return { value: formatDocumentNumber('invoice', year, nextDocumentValue(ctx, 'invoice', year)) };
  },
  V9: () => ({ count: DUNNING_LEVELS.length }),
};

/** Run every probe once (one read per step), as evidence by step id. */
export function probeAll(ctx: WorkspaceContext): Map<string, SetupEvidence | null> {
  const out = new Map<string, SetupEvidence | null>();
  for (const [id, probe] of Object.entries(SETUP_PROBES)) out.set(id, probe(ctx));
  return out;
}
