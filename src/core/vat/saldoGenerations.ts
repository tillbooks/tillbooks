/**
 * F11: the ONLY module that may name the Saldo approval tables or the method eras in SQL.
 *
 * ## Why the encapsulation is a rule and not a preference
 *
 * The previous attempt at multi-rate Saldo turned `vat_saldo_rate` from a CURRENT-STATE table into a
 * HISTORY table and left the name alone. Three independent reviews later, two queries outside the
 * change were still counting its rows as current state:
 *
 *   - `ech0217.ts` refused a lawful export with `saldo_rates_exceed_form_lines configuredRates=3`
 *     for a workspace that had held exactly ONE Saldosteuersatz in every period of its life, because
 *     it had been re-granted twice;
 *   - `resolveTax.saldoOutputFormLine` read `rates.length === 1` as "one approved rate" and, once a
 *     second generation existed, reported NO Ziffer at all on every preview, while the return it
 *     previewed still filed under 323.
 *
 * Neither was in the diff. Both were silent wrong answers rather than crashes. So generation 5 drops
 * `vat_saldo_rate` outright and `test/vat/saldo-table-encapsulation.test.mjs` refuses any SQL naming
 * the new tables outside this file. A stale reader is now a `no such table` in a test run instead of
 * a wrong figure on a signed form, and a NEW stale reader cannot be written at all.
 *
 * ## The two questions every consumer actually has
 *
 * Not "what is configured" but "what governed THIS period", and "did it change inside it". Both are
 * answered here, both take a date, and neither has a variant that forgets to. `generationsGoverning`
 * and `methodsGoverning` return a LIST precisely so a caller cannot receive one row for a period two
 * approvals govern and file it as though one did.
 *
 * ## The statutory basis, fetched from Fedlex, title checked before quoting
 *
 * MWSTV (SR 641.201), ELI `cc/2009/828`, Stand 1. Januar 2025, AS 2024 485:
 *
 *   Art. 84 Abs. 3  Steuerpflichtige Personen, denen mehrere Saldosteuersätze bewilligt wurden,
 *                   müssen die Erträge für jeden dieser Saldosteuersätze separat verbuchen.
 *   Art. 86 Abs. 1  Für jede Tätigkeit, deren Anteil am Gesamtumsatz aus steuerbaren Leistungen mehr
 *                   als 10 Prozent beträgt, wird der dafür festgelegte Saldosteuersatz bewilligt.
 *   Art. 86 Abs. 3  Die Umsätze von Tätigkeiten mit gleichem Saldosteuersatz sind bei der Abklärung,
 *                   ob die 10-Prozent-Grenze überschritten wird, zusammenzuzählen.
 *   Art. 88 Abs. 1  Die Umsätze aus Tätigkeiten der steuerpflichtigen Person, der mehr als ein
 *                   Saldosteuersatz bewilligt worden ist, sind zum bewilligten Saldosteuersatz zu
 *                   versteuern, der für die betreffende Tätigkeit festgelegt ist.
 *   Art. 88 Abs. 6  Die steuerpflichtige Person kann den gesamten Umsatz aus steuerbaren Leistungen
 *                   freiwillig zum höchsten bewilligten Saldosteuersatz abrechnen.
 *
 * Art. 85 and Art. 87 are both "Aufgehoben durch Ziff. I der V vom 21. Aug. 2024, mit Wirkung seit
 * 1. Jan. 2025", so the old two-rate cap is gone and a third approved rate is reachable config.
 *
 * MWSTG (SR 641.20) Art. 37 Abs. 4, for the method eras: "Wechsel sind jeweils auf Beginn einer
 * Steuerperiode möglich."
 *
 * §H-TENANT: every statement below carries `workspace_id`, including both sides of every join.
 */

import type { WorkspaceContext } from '../context.js';

/** The sentinel opening day of a workspace's FIRST approval and FIRST method era. */
export const OPEN_FROM_THE_START = '0001-01-01';

/** The ESTV Ziffer of a Saldosteuersatz by 1-based position (form DM_0536_04 / 01.24: 323, 333). */
const SALDO_FORM_LINE_BY_POSITION: readonly string[] = ['323', '333'];

/**
 * The PRE-2025 Ziffer for a rate position, or null past the second.
 *
 * Read A07 §3.1a before using this. Up to 31.12.2024 the ESTV form numbered its Saldo rows by
 * (rate position x rate era): the middle digit is the position (2 = 1. Satz, 3 = 2. Satz) and the
 * last digit is the era. That form stops at two rows, so a third position genuinely has no box and
 * null is the honest answer for a Berichtigungsabrechnung covering such a period.
 *
 * It is NOT the answer for a period from 01.01.2025. There the position dimension does not exist
 * (`saldoDeclarationRegimeForPeriod` below), and reading this function as though it still governed
 * is what put a shipped two-rate return on Ziffer 333, a box the current form does not have.
 */
export function saldoFormLineForPosition(position: number): string | null {
  return SALDO_FORM_LINE_BY_POSITION[position - 1] ?? null;
}

/**
 * The last day the ESTV form numbered its Saldo rows per rate position.
 *
 * The same boundary `methodElementForPeriod` uses to choose `netTaxRateMethod` over
 * `simpleTaxRateMethod`, and deliberately so: the per-Tätigkeit accumulation eCH-0217 requires from
 * 01.01.2025 and the Beiblatt that replaced the second Ziffer are two faces of one regime change.
 */
export const SALDO_PER_POSITION_LAST_DAY = '2024-12-31';

/**
 * How the reported period declares its Saldosteuersätze onto the ESTV form.
 *
 * `per_position` (up to 31.12.2024): one Ziffer per approved rate, and at most two.
 * `beiblatt`    (from 01.01.2025):   ONE Ziffer per rate era carrying every approved rate, with the
 *                                    per-rate split as annex data. No ceiling on the rate count.
 *
 * MWST-Info 12, Stand 01.01.2025, Ziff. 18.1.4, fetched and title-checked: "Ziffer 322: Leistungen
 * bis 31.12.2023 / Ziffer 323: Leistungen ab 01.01.2024. Unter diesen Ziffern wird die MWST auf dem
 * Entgelt aus steuerbaren Leistungen berechnet, das unter Ziffer 299 (Ziff. 200 abzüglich Ziff. 289)
 * gesamthaft deklariert wurde. Die Deklaration erfolgt über das Beiblatt zu den Ziffern 322 und 323,
 * in welchem das Entgelt - sofern die ESTV mehrere SSS bewilligt hat - auf die verschiedenen SSS
 * aufzuteilen ist."
 *
 * The 30.08.2024 edition of the same publication, Ziff. 21.1.4 renumbered to 20.1.4, is the edition
 * that GOVERNED 2024 and it reads: "Ziffer 322: Leistungen bis 31.12.2023 (1. Satz) / Ziffer 323:
 * Leistungen ab 01.01.2024 (1. Satz) / Ziffer 332: Leistungen bis 31.12.2023 (2. Satz) / Ziffer 333:
 * Leistungen ab 01.01.2024 (2. Satz)", splitting the Entgelt "sofern die ESTV ZWEI SSS bewilligt hat
 * ... auf die BEIDEN SSS". Same two rate eras as the 2025 edition, four Ziffern instead of two.
 * `grep -c "33[23]"` over the 01.01.2025 edition returns 0. So this is a change in the FORM, and a
 * pre-2025 correction return must keep declaring the way that period's form did.
 *
 * The period, never today's date: a Berichtigungsabrechnung filed in 2027 for S2/2024 declares on
 * the 2024 form (A07 §3, MWSTG Art. 72).
 *
 * ## A period that STRADDLES the boundary belongs to neither, and says so
 *
 * This used to be a total function on `periodEnd` alone, which quietly assigned a period running
 * 01.07.2024 to 30.06.2025 to the `beiblatt` regime and put all of 2024 on the 2025 form. Its stated
 * twin, `methodElementForPeriod`, refuses that same span with `{ ok: false, straddles: true }`, so
 * the two were not in fact "the same boundary" and A07 §3.1a had no row for the case. Nothing could
 * be FILED, because the export refused, but the screen showed a figure computed under the wrong
 * regime and nothing said so.
 *
 * A straddling period is not a statutory Abrechnungsperiode in the first place (eCH-0217 Kap. 7.3
 * fixes the Saldo period at six months, rejection rule MWST-0003), so `null` here is the honest
 * answer and the caller turns it into a refusal.
 */
export function saldoDeclarationRegimeForPeriod(
  periodStart: string,
  periodEnd: string,
): 'per_position' | 'beiblatt' | null {
  if (periodEnd <= SALDO_PER_POSITION_LAST_DAY) return 'per_position';
  if (periodStart > SALDO_PER_POSITION_LAST_DAY) return 'beiblatt';
  return null;
}

export interface SaldoRateRow {
  position: number;
  rateBp: number;
  formLine: string | null;
}

export interface SaldoActivityRow {
  activityId: string;
  /** The Tätigkeit as the ESTV named it in the Bewilligung. */
  name: string;
  /** The ESTV's five-character Tätigkeitscode, required by eCH-0217 from 01.01.2025. Null until known. */
  activityCode: string | null;
  /** The 1-based rate position this Tätigkeit was approved at. */
  position: number;
  rateBp: number;
  formLine: string | null;
  accounts: { accountId: string; number: string; name: string }[];
}

export interface SaldoGeneration {
  validFrom: string;
  validTo: string | null;
  createdAt: string;
  rates: SaldoRateRow[];
  activities: SaldoActivityRow[];
}

export interface MethodEra {
  validFrom: string;
  validTo: string | null;
  method: string;
  timing: string;
  /** Whether the company was registered: the flag for the open era, what stood when it closed for a closed one (null: not recorded). */
  registered: boolean | null;
}

// --- Method eras ---------------------------------------------------------------------------------
//
// `vat_method_era` holds CLOSED historical eras only, and `workspace.vat_method` remains the CURRENT
// method, exactly as it always was. That is deliberate rather than lazy: making the era table
// authoritative would have required every writer of `workspace.vat_method` (A00 setup, the bootstrap
// verb, the company profile) to learn about eras, and a versioning scheme whose correctness depends
// on four callers remembering to participate is the same shape of defect this file exists to close.
// Here the invariant is local: the tail is whatever the workspace row says, and a row in this table
// exists only because someone recorded a dated change.

interface EraRow {
  valid_from: string;
  valid_to: string | null;
  method: string;
  timing: string;
  registered: number | null;
}

function currentMethod(ctx: WorkspaceContext): { method: string; timing: string; registered: boolean } {
  const ws = ctx.store.db
    .prepare('SELECT vat_method, vat_accounting, vat_registered FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { vat_method: string | null; vat_accounting: string | null; vat_registered: number } | undefined;
  return { method: ws?.vat_method ?? 'none', timing: ws?.vat_accounting ?? 'soll', registered: ws?.vat_registered === 1 };
}

/** Every recorded historical era, oldest first. The current method is NOT among them. */
function closedEras(ctx: WorkspaceContext): MethodEra[] {
  const rows = ctx.store.db
    .prepare(
      'SELECT valid_from, valid_to, method, timing, registered FROM vat_method_era WHERE workspace_id = ? ORDER BY valid_from',
    )
    .all(ctx.workspaceId) as EraRow[];
  return rows.map((r) => ({ validFrom: r.valid_from, validTo: r.valid_to, method: r.method, timing: r.timing, registered: r.registered === null ? null : r.registered === 1 }));
}

/**
 * The method eras overlapping `[from, to]`, oldest first. Never empty.
 *
 * A caller that receives more than one is looking at a period the law does not let it file as a
 * unit: MWSTG Art. 37 Abs. 4 puts a method change at the start of a Steuerperiode, so a period
 * spanning one spans two tax regimes and there is no single correct figure for it.
 */
export function methodsGoverning(ctx: WorkspaceContext, from: string, to: string): MethodEra[] {
  const closed = closedEras(ctx);
  const current = currentMethod(ctx);
  const tailFrom = closed.length === 0 ? OPEN_FROM_THE_START : nextDay(closed[closed.length - 1]!.validTo as string);
  const all: MethodEra[] = [...closed, { validFrom: tailFrom, validTo: null, ...current }];
  return all.filter((e) => e.validFrom <= to && (e.validTo === null || e.validTo >= from));
}

/** The method governing one day. Never null: an unconfigured workspace answers `none`. */
export function methodOn(ctx: WorkspaceContext, day: string): MethodEra {
  const governing = methodsGoverning(ctx, day, day);
  return governing[governing.length - 1] as MethodEra;
}

/**
 * Does `day` lie outside the VAT duty of a book that has it at another time? Nothing NEW on such a day shows VAT (MWSTG Art. 27
 * Abs. 1) or deducts it (Art. 28 Abs. 1); what stands in the books is read as it was booked. A book that never had a method answers false: nobody said yet whether its company is registered.
 */
export function outsideVatDuty(ctx: WorkspaceContext, day: string): boolean {
  return methodOn(ctx, day).method === 'none' && allMethodEras(ctx).some((era) => era.method !== 'none');
}

/** Every era with the open one last: what `methodTimeline.ts` works on. */
export function allMethodEras(ctx: WorkspaceContext): MethodEra[] {
  return methodsGoverning(ctx, OPEN_FROM_THE_START, '9999-12-31');
}

/**
 * Store the closed eras of `after` (`methodTimeline.ts` worked it out from `before`). The open one is the workspace row, which the
 * caller writes. A row that stands is not touched, so it keeps who recorded it and when.
 */
export function storeMethodEras(ctx: WorkspaceContext, before: MethodEra[], after: MethodEra[]): void {
  const key = (e: MethodEra): string => JSON.stringify([e.validFrom, e.validTo, e.method, e.timing, e.registered]);
  const [old, now] = [before.filter((e) => e.validTo !== null), after.filter((e) => e.validTo !== null)];
  const [had, has] = [new Set(old.map(key)), new Set(now.map(key))];
  for (const e of old.filter((x) => !has.has(key(x)))) {
    ctx.store.db.prepare('DELETE FROM vat_method_era WHERE workspace_id = ? AND valid_from = ?').run(ctx.workspaceId, e.validFrom);
  }
  for (const e of now.filter((x) => !had.has(key(x)))) {
    ctx.store.db
      .prepare('INSERT INTO vat_method_era (workspace_id, valid_from, valid_to, method, timing, created_at, created_by, registered) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.workspaceId, e.validFrom, e.validTo, e.method, e.timing, ctx.clock.now(), ctx.actor ?? null, e.registered === null ? null : e.registered ? 1 : 0);
  }
}

// --- Saldo approval generations ------------------------------------------------------------------

/** Every recorded Bewilligung, oldest first, with its rates and Tätigkeiten. */
export function listGenerations(ctx: WorkspaceContext): SaldoGeneration[] {
  const gens = ctx.store.db
    .prepare(
      'SELECT valid_from, valid_to, created_at FROM vat_saldo_generation WHERE workspace_id = ? ORDER BY valid_from',
    )
    .all(ctx.workspaceId) as { valid_from: string; valid_to: string | null; created_at: string }[];
  return gens.map((g) => hydrate(ctx, g.valid_from, g.valid_to, g.created_at));
}

/**
 * The Bewilligungen overlapping `[from, to]`, oldest first. EMPTY means the workspace never recorded
 * one, which under Saldo is `needs_vat_config` and never a guess.
 */
export function generationsGoverning(ctx: WorkspaceContext, from: string, to: string): SaldoGeneration[] {
  const gens = ctx.store.db
    .prepare(
      `SELECT valid_from, valid_to, created_at FROM vat_saldo_generation
        WHERE workspace_id = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to >= ?)
        ORDER BY valid_from`,
    )
    .all(ctx.workspaceId, to, from) as { valid_from: string; valid_to: string | null; created_at: string }[];
  return gens.map((g) => hydrate(ctx, g.valid_from, g.valid_to, g.created_at));
}

/** The Bewilligung governing one day, or null when none does. */
export function generationOn(ctx: WorkspaceContext, day: string): SaldoGeneration | null {
  return generationsGoverning(ctx, day, day)[0] ?? null;
}

/** The open (unclosed) Bewilligung, or null. There is at most one, by construction of `openGeneration`. */
export function openGeneration(ctx: WorkspaceContext): SaldoGeneration | null {
  const row = ctx.store.db
    .prepare(
      `SELECT valid_from, valid_to, created_at FROM vat_saldo_generation
        WHERE workspace_id = ? AND valid_to IS NULL ORDER BY valid_from DESC LIMIT 1`,
    )
    .get(ctx.workspaceId) as { valid_from: string; valid_to: string | null; created_at: string } | undefined;
  return row === undefined ? null : hydrate(ctx, row.valid_from, row.valid_to, row.created_at);
}

/** The newest recorded `valid_from`, open or closed. Used to refuse an out-of-order approval. */
export function latestGenerationFrom(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT MAX(valid_from) AS m FROM vat_saldo_generation WHERE workspace_id = ?')
    .get(ctx.workspaceId) as { m: string | null };
  return row.m;
}

function hydrate(
  ctx: WorkspaceContext,
  validFrom: string,
  validTo: string | null,
  createdAt: string,
): SaldoGeneration {
  const rates = ctx.store.db
    .prepare(
      `SELECT position, rate_bp, form_line FROM vat_saldo_generation_rate
        WHERE workspace_id = ? AND valid_from = ? ORDER BY position`,
    )
    .all(ctx.workspaceId, validFrom) as { position: number; rate_bp: number; form_line: string | null }[];

  const byPosition = new Map(rates.map((r) => [r.position, r]));

  const activities = ctx.store.db
    .prepare(
      `SELECT activity_id, name, activity_code, position FROM vat_saldo_activity
        WHERE workspace_id = ? AND valid_from = ? ORDER BY position, activity_id`,
    )
    .all(ctx.workspaceId, validFrom) as {
    activity_id: string;
    name: string;
    activity_code: string | null;
    position: number;
  }[];

  // The account rows join `account` for the number and name a person recognises. Both sides of the
  // join carry the workspace (§H-TENANT): `m.workspace_id = ?` selects the mapping and
  // `a.workspace_id = m.workspace_id` keeps the account on the same tenant, so neither half can leak.
  const accounts = ctx.store.db
    .prepare(
      `SELECT m.activity_id AS activity_id, m.account_id AS account_id, a.number AS number, a.name AS name
         FROM vat_saldo_activity_account m
         JOIN account a ON a.id = m.account_id AND a.workspace_id = m.workspace_id
        WHERE m.workspace_id = ? AND m.valid_from = ?
        ORDER BY a.number`,
    )
    .all(ctx.workspaceId, validFrom) as {
    activity_id: string;
    account_id: string;
    number: string;
    name: string;
  }[];

  const accountsByActivity = new Map<string, { accountId: string; number: string; name: string }[]>();
  for (const a of accounts) {
    const list = accountsByActivity.get(a.activity_id);
    const entry = { accountId: a.account_id, number: a.number, name: a.name };
    if (list === undefined) accountsByActivity.set(a.activity_id, [entry]);
    else list.push(entry);
  }

  return {
    validFrom,
    validTo,
    createdAt,
    rates: rates.map((r) => ({ position: r.position, rateBp: r.rate_bp, formLine: r.form_line })),
    activities: activities.map((a) => {
      const rate = byPosition.get(a.position);
      return {
        activityId: a.activity_id,
        name: a.name,
        activityCode: a.activity_code,
        position: a.position,
        rateBp: rate?.rate_bp ?? 0,
        formLine: rate?.form_line ?? null,
        accounts: accountsByActivity.get(a.activity_id) ?? [],
      };
    }),
  };
}

export interface WriteGenerationInput {
  validFrom: string;
  rates: { rateBp: number }[];
  activities: {
    activityId: string;
    name: string;
    activityCode?: string | null;
    position: number;
    accountIds: string[];
  }[];
}

function deleteGeneration(ctx: WorkspaceContext, validFrom: string): void {
  for (const table of ['vat_saldo_activity_account', 'vat_saldo_activity', 'vat_saldo_generation_rate', 'vat_saldo_generation']) {
    ctx.store.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND valid_from = ?`).run(ctx.workspaceId, validFrom);
  }
}

/**
 * Write one Bewilligung, replacing whatever is stored at that `validFrom`.
 *
 * REPLACING AT ONE `validFrom` IS NOT THE OLD WHOLESALE DELETE. The old code deleted every row for
 * the workspace; this deletes only the generation being written, so no other generation can be
 * touched by a save and the history cannot be lost to a re-save. The caller decides WHICH
 * `validFrom` it is writing (a correction rewrites the open one, a new grant opens a new one), which
 * is the fork MWSTV Art. 84 Abs. 2 makes real: an ESTV Neuzuteilung is a new approval, a typo is not.
 */
export function writeGeneration(ctx: WorkspaceContext, input: WriteGenerationInput): void {
  const { validFrom } = input;
  const db = ctx.store.db;
  deleteGeneration(ctx, validFrom);

  if (input.rates.length === 0) return;

  db.prepare(
    `INSERT INTO vat_saldo_generation (workspace_id, valid_from, valid_to, created_at, created_by)
     VALUES (?, ?, NULL, ?, ?)`,
  ).run(ctx.workspaceId, validFrom, ctx.clock.now(), ctx.actor ?? null);

  for (let i = 0; i < input.rates.length; i += 1) {
    const position = i + 1;
    db.prepare(
      `INSERT INTO vat_saldo_generation_rate (workspace_id, valid_from, position, rate_bp, form_line)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(ctx.workspaceId, validFrom, position, input.rates[i]!.rateBp, saldoFormLineForPosition(position));
  }

  for (const a of input.activities) {
    db.prepare(
      `INSERT INTO vat_saldo_activity (workspace_id, valid_from, activity_id, position, name, activity_code)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(ctx.workspaceId, validFrom, a.activityId, a.position, a.name, a.activityCode ?? null);
    for (const accountId of a.accountIds) {
      // The PRIMARY KEY (workspace_id, valid_from, account_id) refuses a second Tätigkeit claiming an
      // account this generation already mapped. That is a real constraint failure and not something
      // to swallow: two Tätigkeiten owning one Ertragskonto would double-count its turnover.
      db.prepare(
        `INSERT INTO vat_saldo_activity_account (workspace_id, valid_from, account_id, activity_id)
         VALUES (?, ?, ?, ?)`,
      ).run(ctx.workspaceId, validFrom, accountId, a.activityId);
    }
  }
}

/** An approval without its day of record: what `methodTimeline.ts` works on. */
export interface ApprovalTerms {
  rates: { rateBp: number }[];
  activities: { activityId: string; name: string; activityCode: string | null; position: number; accountIds: string[] }[];
}
export interface Approval extends ApprovalTerms {
  validFrom: string;
  validTo: string | null;
}

/**
 * All of an approval a return reads, as one comparable string. The name of a Tätigkeit is a label and no part of it: it reaches no
 * return, no Ziffer and no eCH-0217 file. The rates, the rate of each Tätigkeit, its Ertragskonten and its official code do.
 */
export function approvalFingerprint(terms: ApprovalTerms): string {
  const rates = terms.rates.map((r) => r.rateBp).join(',');
  const activities = terms.activities.map((a) => `${a.activityId}|${a.activityCode ?? ''}|${a.position}|${[...a.accountIds].sort().join('+')}`).sort().join(';');
  return `${rates}#${activities}`;
}
/** Store the approvals `methodTimeline.ts` worked out. One that stands or only ends on another day keeps its row, so also who recorded it and when. */
export function storeApprovals(ctx: WorkspaceContext, before: Approval[], after: Approval[]): void {
  const stands = (a: Approval, b: Approval): boolean => a.validFrom === b.validFrom && approvalFingerprint(a) === approvalFingerprint(b);
  for (const b of before.filter((x) => !after.some((a) => stands(a, x)))) deleteGeneration(ctx, b.validFrom);
  const close = ctx.store.db.prepare('UPDATE vat_saldo_generation SET valid_to = ? WHERE workspace_id = ? AND valid_from = ?');
  const rename = ctx.store.db.prepare('UPDATE vat_saldo_activity SET name = ? WHERE workspace_id = ? AND valid_from = ? AND activity_id = ?');
  for (const a of after) {
    if (before.some((b) => stands(a, b))) for (const x of a.activities) rename.run(x.name, ctx.workspaceId, a.validFrom, x.activityId);
    else writeGeneration(ctx, a);
    close.run(a.validTo, ctx.workspaceId, a.validFrom);
  }
}

/** The approvals on record in the shape `methodTimeline.ts` works on, oldest first. */
export function listApprovals(ctx: WorkspaceContext): Approval[] {
  return listGenerations(ctx).map((g) => ({
    validFrom: g.validFrom,
    validTo: g.validTo,
    rates: g.rates.map((r) => ({ rateBp: r.rateBp })),
    activities: g.activities.map((a) => ({ activityId: a.activityId, name: a.name, activityCode: a.activityCode, position: a.position, accountIds: a.accounts.map((x) => x.accountId) })),
  }));
}

/** Close every open generation older than `validFrom` at the day before it. */
export function closeGenerationsBefore(ctx: WorkspaceContext, validFrom: string): void {
  ctx.store.db
    .prepare(
      `UPDATE vat_saldo_generation SET valid_to = ?
        WHERE workspace_id = ? AND valid_from < ? AND valid_to IS NULL`,
    )
    .run(previousDay(validFrom), ctx.workspaceId, validFrom);
}

// --- The MWSTV Art. 88 Abs. 6 election ------------------------------------------------------------

export type SaldoDeclarationBasis = 'per_activity' | 'highest_rate';

/**
 * The declaration basis a workspace elected for a Steuerperiode, or null.
 *
 * Unlike the FX conversion basis this does NOT carry forward. Art. 88 Abs. 1 is the default the
 * ordinance states, and Abs. 6 is a voluntary departure from it: carrying a voluntary simplification
 * silently into the next year would file a person's turnover at the highest approved rate because
 * they once chose to, which is a decision they did not make. An unelected year splits per Tätigkeit.
 */
export function electedDeclarationBasis(ctx: WorkspaceContext, taxPeriod: string): SaldoDeclarationBasis | null {
  const row = ctx.store.db
    .prepare('SELECT basis FROM vat_saldo_declaration_election WHERE workspace_id = ? AND tax_period = ?')
    .get(ctx.workspaceId, taxPeriod) as { basis: string } | undefined;
  if (row === undefined) return null;
  return row.basis === 'highest_rate' ? 'highest_rate' : 'per_activity';
}

/** Every recorded election, newest Steuerperiode first. */
export function listDeclarationElections(
  ctx: WorkspaceContext,
): { taxPeriod: string; basis: SaldoDeclarationBasis; electedAt: string }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT tax_period, basis, created_at FROM vat_saldo_declaration_election
        WHERE workspace_id = ? ORDER BY tax_period DESC`,
    )
    .all(ctx.workspaceId) as { tax_period: string; basis: string; created_at: string }[];
  return rows.map((r) => ({
    taxPeriod: r.tax_period,
    basis: r.basis === 'highest_rate' ? 'highest_rate' : 'per_activity',
    electedAt: r.created_at,
  }));
}

/** Record (or replace) the elected basis for one Steuerperiode. */
export function writeDeclarationElection(
  ctx: WorkspaceContext,
  input: { taxPeriod: string; basis: SaldoDeclarationBasis },
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO vat_saldo_declaration_election (workspace_id, tax_period, basis, created_at, created_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, tax_period) DO UPDATE SET
         basis = excluded.basis, created_at = excluded.created_at, created_by = excluded.created_by`,
    )
    .run(ctx.workspaceId, input.taxPeriod, input.basis, ctx.clock.now(), ctx.actor ?? null);
}

// --- Day arithmetic ------------------------------------------------------------------------------
//
// UTC only, on ISO days. `Date.UTC` is used rather than string surgery because month lengths and
// leap years are exactly where hand-rolled date maths goes wrong, and a boundary landing one day out
// moves a whole period into the wrong generation.

function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map((n) => Number(n));
  const t = Date.UTC(y as number, (m as number) - 1, (d as number) + delta);
  const shifted = new Date(t);
  const yy = String(shifted.getUTCFullYear()).padStart(4, '0');
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** The day before `day`. The predecessor generation's NEW LAST DAY, which the Studio teaches with. */
export function previousDay(day: string): string {
  return shiftDay(day, -1);
}

export function nextDay(day: string): string {
  return shiftDay(day, 1);
}
