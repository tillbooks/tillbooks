/**
 * Q01 (D242), Lohn im Hauptbuch: the payroll settlements, ONE previewed A02 entry each.
 *
 * The wage journal credits the liabilities the provider computed (2270 Sozialversicherungen, 2279
 * Quellensteuer). This verb clears them when the counterparty's statement arrives, so 2270 and 2279 come back
 * to zero instead of growing:
 *   - `insurer_bill` (lo-use-settlement, lo-use-fak-offset, lo-use-vk-cost): an Akonto or periodic bill of the
 *     Ausgleichskasse, FAK, UVG, UVGZ, BVG or KTG insurer. Debit 2270 the contributions; credit 2270 the
 *     family allowances the employer paid out with the wage and the FAK offsets; debit the Verwaltungskosten to
 *     their own expense account; the net goes to the counter account (the bank by default).
 *   - `insurer_final` (lo-use-ak-final): the Schlussabrechnung. The difference between the year's final total
 *     and the Akonto billed books against 2270; a credit balance books the other way.
 *   - `qst_remittance` (lo-qst-settlement): the tax withheld leaves 2279; the Bezugsprovision the employer keeps
 *     is income, never an expense reduction (n27, n46).
 *   - `qst_correction` (lo-qst-correction): a correction after year end, claim or refund, against 2279.
 *   - `eo_refund` / `kae_refund` (lo-abs-eo-refund, lo-abs-kae): an EO, Taggeld, Kurzarbeit or Schlechtwetter
 *     refund books against the wage cost.
 *
 * TILL computes no wage and no contribution: every amount comes from the statement. The engine only adds the
 * legs and checks that they match the statement's total (`statement_mismatch` with the Rappen difference).
 *
 * MONEY PATH: preview first, nothing written and the key not consumed until `confirm:true` (P8); one A02
 * posting through `postEntryInternalChecked` (P3), idempotent on ROWS; the row in `payroll_settlements` is
 * append-only (trigger); a wrong settlement is taken back with `reverse_entry` (OR 957a), never edited.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { LineInput } from '../ledger/postEntry.js';
import { getSetting } from '../settings/settings.js';
import { SUMMARY_MARKER, isCalendarPeriod, payrollGlDetail } from './glDetail.js';
import { maskPayrollOutcome } from './fieldMap.js';
import { QST_CAPITAL_COMMISSION, qstCommissionRate } from './statutory/qstCommission.js';
import type { QstChannel } from './statutory/qstCommission.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';

export const PAYROLL_SETTLEMENT_KINDS = ['insurer_bill', 'insurer_final', 'qst_remittance', 'qst_correction', 'eo_refund', 'kae_refund'] as const;
export type PayrollSettlementKind = (typeof PAYROLL_SETTLEMENT_KINDS)[number];

/** The insurers a social-insurance statement comes from (Ausgleichskasse, FAK, UVG, UVGZ, BVG, KTG). */
export const PAYROLL_INSURERS = ['ak', 'fak', 'uvg', 'uvgz', 'bvg', 'ktg'] as const;
export type PayrollInsurer = (typeof PAYROLL_INSURERS)[number];

const INSURER_LABEL_DE: Readonly<Record<PayrollInsurer, string>> = {
  ak: 'Ausgleichskasse',
  fak: 'Familienausgleichskasse',
  uvg: 'Unfallversicherung',
  uvgz: 'UVG-Zusatzversicherung',
  bvg: 'Pensionskasse',
  ktg: 'Krankentaggeldversicherung',
};

const KIND_LABEL_DE: Readonly<Record<PayrollSettlementKind, string>> = {
  insurer_bill: 'Rechnung',
  insurer_final: 'Schlussabrechnung',
  qst_remittance: 'Quellensteuer-Abrechnung',
  qst_correction: 'Quellensteuer-Korrektur',
  eo_refund: 'Rückerstattung EO / Taggeld',
  kae_refund: 'Kurzarbeits- / Schlechtwetterentschädigung',
};

export interface PayrollSettlementInput {
  kind?: PayrollSettlementKind;
  insurer?: PayrollInsurer;
  contactId?: string;
  /** The statement's period, free text such as `2026-11` or `2026` (shown, never computed with). */
  period?: string;
  entryDate?: string;
  contributionsMinor?: number;
  allowancesMinor?: number;
  adminCostMinor?: number;
  /** The statement's own total; when given, the computed net must equal it. */
  payableMinor?: number;
  finalTotalMinor?: number;
  akontoBilledMinor?: number;
  taxMinor?: number;
  commissionMinor?: number;
  canton?: string;
  channel?: QstChannel;
  capitalPayment?: boolean;
  amountMinor?: number;
  direction?: 'payable' | 'refund';
  offsetAccount?: string;
  counterAccount?: string;
  /** For a Quellensteuer correction: whose correction it is, kept in the audit chain only. */
  employeeId?: string;
  statementFileRef?: string;
  description?: string;
  confirm?: boolean;
  idempotencyKey: string;
}

class SettlementAbort {
  constructor(public readonly result: Result) {}
}

interface Leg {
  accountNumber: string;
  debitMinor: number;
  creditMinor: number;
  role: string;
}

function isRappen(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function optRappen(input: PayrollSettlementInput, field: keyof PayrollSettlementInput): Result | undefined {
  const v = input[field];
  if (v === undefined) return undefined;
  if (!isRappen(v)) return err('invalid_input', { field, reason: 'a non-negative integer in Rappen' });
  return undefined;
}

/** A signed amount as one leg on the right side (positive debit, negative credit), or no leg at zero. */
function signed(accountNumber: string, amount: number, role: string): Leg[] {
  if (amount === 0) return [];
  return [{ accountNumber, debitMinor: amount > 0 ? amount : 0, creditMinor: amount < 0 ? -amount : 0, role }];
}

/** The pure leg builder: what the statement books, before any account is resolved or any row written. */
export function settlementLegs(
  ctx: WorkspaceContext,
  input: PayrollSettlementInput,
): { ok: true; legs: Leg[]; notes: Record<string, unknown> } | { ok: false; error: Result } {
  const kind = input.kind as PayrollSettlementKind;
  const acct = (key: string): string => String(getSetting<string>(ctx, key));
  const counter = typeof input.counterAccount === 'string' && input.counterAccount !== '' ? input.counterAccount : acct('payroll.settlement_counter_account');
  const social = acct('payroll.social_liability_account');
  const qst = acct('payroll.qst_liability_account');
  for (const f of ['contributionsMinor', 'allowancesMinor', 'adminCostMinor', 'payableMinor', 'finalTotalMinor', 'akontoBilledMinor', 'taxMinor', 'commissionMinor', 'amountMinor'] as const) {
    const bad = optRappen(input, f);
    if (bad !== undefined) return { ok: false, error: bad };
  }
  const fail = (code: string, details: Record<string, unknown>) => ({ ok: false as const, error: err(code, details) });

  if (kind === 'insurer_bill' || kind === 'insurer_final') {
    if (typeof input.insurer !== 'string' || !(PAYROLL_INSURERS as readonly string[]).includes(input.insurer)) {
      return fail('invalid_input', { field: 'insurer', allowed: [...PAYROLL_INSURERS] });
    }
    const admin = input.adminCostMinor ?? 0;
    const adminAccount = acct('payroll.admin_cost_account');
    if (kind === 'insurer_bill') {
      if (!isRappen(input.contributionsMinor) || input.contributionsMinor === 0) {
        return fail('invalid_input', { field: 'contributionsMinor', reason: 'the contributions the statement bills, in Rappen' });
      }
      const allowances = input.allowancesMinor ?? 0;
      const net = input.contributionsMinor - allowances + admin;
      // Critic 25.11 (area 12): compared SIGNED, so a credit statement never passes as a payable.
      if (input.payableMinor !== undefined && input.payableMinor !== net) {
        return fail('statement_mismatch', { payableMinor: input.payableMinor, computedMinor: net, diffRappen: input.payableMinor - net, ...(net < 0 ? { hint: 'the statement is a credit: give no payableMinor' } : {}) });
      }
      const legs: Leg[] = [
        { accountNumber: social, debitMinor: input.contributionsMinor, creditMinor: 0, role: 'contributions' },
        ...(allowances > 0 ? [{ accountNumber: social, debitMinor: 0, creditMinor: allowances, role: 'allowances_offset' }] : []),
        ...(admin > 0 ? [{ accountNumber: adminAccount, debitMinor: admin, creditMinor: 0, role: 'admin_cost' }] : []),
        ...signed(counter, -net, 'counter'),
      ];
      return { ok: true, legs, notes: { netMinor: net } };
    }
    if (!isRappen(input.finalTotalMinor) || !isRappen(input.akontoBilledMinor)) {
      return fail('invalid_input', { field: 'finalTotalMinor/akontoBilledMinor', reason: 'the final total and the Akonto billed, both in Rappen' });
    }
    const diff = input.finalTotalMinor - input.akontoBilledMinor;
    if (diff === 0 && admin === 0) return fail('nothing_to_post', { reason: 'the final statement matches the Akonto billed' });
    const net = diff + admin;
    // Critic 25.11 (area 12): compared SIGNED. A credit statement (net below zero) is never a payable, so a
    // payableMinor given for it is a mismatch, not a match on the absolute amount.
    if (input.payableMinor !== undefined && input.payableMinor !== net) {
      return fail('statement_mismatch', { payableMinor: input.payableMinor, computedMinor: net, diffRappen: input.payableMinor - net, ...(net < 0 ? { hint: 'the statement is a credit: give no payableMinor' } : {}) });
    }
    const legs: Leg[] = [
      ...signed(social, diff, 'final_difference'),
      ...(admin > 0 ? [{ accountNumber: adminAccount, debitMinor: admin, creditMinor: 0, role: 'admin_cost' }] : []),
      ...signed(counter, -net, 'counter'),
    ];
    return { ok: true, legs, notes: { differenceMinor: diff, netMinor: net } };
  }

  if (kind === 'qst_remittance' || kind === 'qst_correction') {
    if (getSetting<string>(ctx, 'payroll.qst_settlement') !== 'on') {
      return fail('feature_off', { setting: 'payroll.qst_settlement', hint: 'turn payroll.qst_settlement on to settle Quellensteuer' });
    }
    if (kind === 'qst_correction') {
      if (!isRappen(input.amountMinor) || input.amountMinor === 0) return fail('invalid_input', { field: 'amountMinor' });
      if (input.direction !== 'payable' && input.direction !== 'refund') return fail('invalid_input', { field: 'direction', allowed: ['payable', 'refund'] });
      const offset = typeof input.offsetAccount === 'string' && input.offsetAccount !== '' ? input.offsetAccount : acct('payroll.refund_account');
      const sign = input.direction === 'payable' ? 1 : -1;
      return {
        ok: true,
        legs: [...signed(offset, sign * input.amountMinor, 'correction_offset'), ...signed(qst, -sign * input.amountMinor, 'qst')],
        notes: { direction: input.direction },
      };
    }
    if (!isRappen(input.taxMinor) || input.taxMinor === 0) return fail('invalid_input', { field: 'taxMinor', reason: 'the tax withheld the statement names, in Rappen' });
    const date = input.entryDate as string;
    // The commission: the statement's figure wins; else the workspace rate; else the dated canton table.
    let commission: number | undefined = input.commissionMinor;
    let rateBp: number | undefined;
    let rateSource: string | undefined;
    const settingBp = Number(getSetting<number>(ctx, 'payroll.qst_commission_bp'));
    if (input.capitalPayment === true) {
      rateBp = QST_CAPITAL_COMMISSION.bp;
      rateSource = QST_CAPITAL_COMMISSION.source;
    } else if (settingBp > 0) {
      rateBp = settingBp;
      rateSource = 'setting payroll.qst_commission_bp';
    } else if (typeof input.canton === 'string' && input.canton !== '') {
      const row = qstCommissionRate(input.canton, input.channel === 'paper' ? 'paper' : 'elm', date);
      if (row !== undefined) {
        rateBp = row.bp;
        rateSource = row.source;
      }
    }
    let computed: number | undefined;
    if (rateBp !== undefined) {
      computed = Math.round((input.taxMinor * rateBp) / 10000);
      if (input.capitalPayment === true) computed = Math.min(computed, QST_CAPITAL_COMMISSION.maxMinor);
    }
    const warnings: Record<string, unknown>[] = [];
    if (commission === undefined) {
      if (computed === undefined) {
        return fail('needs_commission', { hint: 'give commissionMinor from the statement, set payroll.qst_commission_bp, or name the canton' });
      }
      commission = computed;
    } else if (computed !== undefined && Math.abs(commission - computed) > 1) {
      warnings.push({ code: 'commission_differs', statedMinor: commission, computedMinor: computed, rateBp, rateSource });
    }
    if (commission > input.taxMinor) return fail('invalid_input', { field: 'commissionMinor', reason: 'the commission cannot exceed the tax' });
    const net = input.taxMinor - commission;
    if (input.payableMinor !== undefined && input.payableMinor !== net) {
      return fail('statement_mismatch', { payableMinor: input.payableMinor, computedMinor: net, diffRappen: input.payableMinor - net });
    }
    return {
      ok: true,
      legs: [
        { accountNumber: qst, debitMinor: input.taxMinor, creditMinor: 0, role: 'qst' },
        ...(commission > 0 ? [{ accountNumber: acct('payroll.qst_commission_account'), debitMinor: 0, creditMinor: commission, role: 'commission' }] : []),
        ...signed(counter, -net, 'counter'),
      ],
      notes: { commissionMinor: commission, ...(rateBp !== undefined ? { rateBp, rateSource } : {}), netMinor: net, ...(warnings.length > 0 ? { warnings } : {}) },
    };
  }

  // eo_refund, kae_refund
  if (getSetting<string>(ctx, 'payroll.refunds') !== 'on') {
    return fail('feature_off', { setting: 'payroll.refunds', hint: 'turn payroll.refunds on to book EO, Taggeld or Kurzarbeit refunds' });
  }
  if (!isRappen(input.amountMinor) || input.amountMinor === 0) return fail('invalid_input', { field: 'amountMinor' });
  return {
    ok: true,
    legs: [
      { accountNumber: counter, debitMinor: input.amountMinor, creditMinor: 0, role: 'counter' },
      { accountNumber: acct('payroll.refund_account'), debitMinor: 0, creditMinor: input.amountMinor, role: 'refund' },
    ],
    notes: {},
  };
}

/** Preview then post one payroll settlement. */
export function payrollSettlementPost(ctx: WorkspaceContext, input: PayrollSettlementInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.kind !== 'string' || !(PAYROLL_SETTLEMENT_KINDS as readonly string[]).includes(input.kind)) {
    return err('invalid_input', { field: 'kind', allowed: [...PAYROLL_SETTLEMENT_KINDS] });
  }
  if (typeof input.entryDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.entryDate)) return err('invalid_input', { field: 'entryDate' });
  // SR-C (A24 US-A24.87): under `summary` a period is a calendar period and nothing else, refused before anything is
  // read or written, so a name typed where a period belongs never reaches the settlement row a `read_books` caller
  // lists. Under `per_person` (today) the free text stays, as it reaches the entry text there anyway (D278).
  if (input.period !== undefined && !isCalendarPeriod(input.period) && payrollGlDetail(ctx) === 'summary') {
    return err('invalid_input', { field: 'period', accepted: ['YYYY', 'YYYY-MM', 'YYYY-Qn', 'YYYY-Hn'], setting: 'payroll.gl_detail' });
  }
  if (input.contactId !== undefined) {
    const c = ctx.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.contactId);
    if (c === undefined) return err('not_found', { field: 'contactId', contactId: input.contactId });
  }
  if (input.employeeId !== undefined) {
    const e = ctx.store.db.prepare('SELECT id FROM employee WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.employeeId);
    if (e === undefined) return err('not_found', { field: 'employeeId', employeeId: input.employeeId });
  }
  if (input.statementFileRef !== undefined) {
    const f = ctx.store.db.prepare('SELECT id FROM stored_file WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.statementFileRef);
    if (f === undefined) return err('not_found', { field: 'statementFileRef', fileRef: input.statementFileRef });
  }
  const built = settlementLegs(ctx, input);
  if (!built.ok) return built.error;

  // Resolve every account (§H-TENANT); an account the chart lacks is named, never guessed.
  const resolved: { id: string; number: string; leg: Leg }[] = [];
  for (const leg of built.legs) {
    const row = ctx.store.db
      .prepare('SELECT id, number FROM account WHERE workspace_id = ? AND number = ?')
      .get(ctx.workspaceId, leg.accountNumber) as { id: string; number: string } | undefined;
    if (row === undefined) {
      return err('unknown_account', { accountNumber: leg.accountNumber, role: leg.role, hint: 'create the account or point the payroll.* account setting at an existing one' });
    }
    resolved.push({ id: row.id, number: row.number, leg });
  }
  const kind = input.kind as PayrollSettlementKind;
  const head = input.insurer !== undefined && (kind === 'insurer_bill' || kind === 'insurer_final')
    ? `${KIND_LABEL_DE[kind]} ${INSURER_LABEL_DE[input.insurer]}`
    : KIND_LABEL_DE[kind];
  // D296: under `payroll.gl_detail = summary` the entry text is the module's own marker, never the caller's
  // description (a free text may name a person, and read_books reads the entry).
  const summary = payrollGlDetail(ctx) === 'summary';
  const description = summary
    ? SUMMARY_MARKER.settlement(head, input.period)
    : input.description ?? (input.period !== undefined ? `${head} ${input.period}` : head);
  // D296 (code critic 19.12.2026 F2): the caller's own description that `summary` keeps out of the entry, MOVED to
  // `payroll_settlement_detail` on confirm, never dropped.
  const movedDescription = summary && typeof input.description === 'string' && input.description.trim() !== '' ? input.description.trim() : null;
  const debit = resolved.reduce((a, r) => a + r.leg.debitMinor, 0);
  const credit = resolved.reduce((a, r) => a + r.leg.creditMinor, 0);
  const preview = {
    kind,
    entryDate: input.entryDate,
    description,
    lines: resolved.map((r) => ({ accountNumber: r.number, debitMinor: r.leg.debitMinor, creditMinor: r.leg.creditMinor, role: r.leg.role })),
    totalDebitMinor: debit,
    totalCreditMinor: credit,
    balanced: debit === credit,
    ...built.notes,
  };
  if (debit !== credit) return err('unbalanced', { diffRappen: debit - credit });
  if (input.confirm !== true) return ok({ preview });

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'payroll_settlement_post');
  if (replayed !== undefined) return replayed;
  const run = (): Result => {
    const lines: LineInput[] = resolved.map((r) => ({
      account: r.id,
      ...(r.leg.debitMinor > 0 ? { debit: r.leg.debitMinor } : { credit: r.leg.creditMinor }),
    }));
    const posted = postEventInternalChecked(ctx, 'payroll settlement posted', {
      date: input.entryDate as string,
      description,
      lines,
      source: 'import',
      idempotencyKey: `${input.idempotencyKey}:pst`,
    }, 'payroll_settlement_post_internal');
    if (!posted.ok) throw new SettlementAbort(posted);
    const entryId = (posted as unknown as { entryId: string }).entryId;
    const id = ctx.ids.next('pst');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_settlements (id, workspace_id, kind, insurer, contact_id, period, posted_entry_id, entry_date, statement_file_id, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, kind, input.insurer ?? null, input.contactId ?? null, input.period ?? null, entryId, input.entryDate, input.statementFileRef ?? null, ctx.actor, at);
    if (movedDescription !== null) {
      ctx.store.db
        .prepare('INSERT INTO payroll_settlement_detail (payroll_settlement_id, workspace_id, description, actor, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, ctx.workspaceId, movedDescription, ctx.actor, at);
    }
    ctx.audit.record({ entityKind: 'payroll_settlement', entityId: id, action: 'post', actor: ctx.actor, at });
    // lo-qst-correction: the person a correction concerns is named in the audit chain, never in a table.
    if (input.employeeId !== undefined) {
      ctx.audit.record({ entityKind: 'payroll_qst_correction_employee', entityId: input.employeeId, action: 'post', actor: ctx.actor, at });
    }
    return ok({ payrollSettlementId: id, postedEntryId: entryId, entryId, kind, preview });
  };
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'payroll_settlement_post', run);
  } catch (e) {
    if (e instanceof SettlementAbort) return e.result;
    throw e;
  }
}

/** The settlements of this workspace, newest first, with the 2270 / 2279 balance they leave (§H-TENANT). */
export function listPayrollSettlements(ctx: WorkspaceContext, input: { from?: string; to?: string; kind?: string }): Result {
  const rows = ctx.store.db
    .prepare('SELECT * FROM payroll_settlements WHERE workspace_id = ? ORDER BY entry_date DESC, created_at DESC, rowid DESC')
    .all(ctx.workspaceId) as {
      id: string; kind: string; insurer: string | null; contact_id: string | null; period: string | null;
      posted_entry_id: string; entry_date: string; statement_file_id: string | null; actor: string; created_at: string;
    }[];
  const kept = rows.filter((r) =>
    (input.from === undefined || r.entry_date >= input.from) &&
    (input.to === undefined || r.entry_date <= input.to) &&
    (input.kind === undefined || r.kind === input.kind));
  const balanceOf = (number: string): number | null => {
    const row = ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS bal, COUNT(a.id) AS n
           FROM account a LEFT JOIN journal_line l ON l.account_id = a.id
           LEFT JOIN journal_entry e ON e.id = l.entry_id AND e.status = 'posted'
          WHERE a.workspace_id = ? AND a.number = ? AND (l.id IS NULL OR e.id IS NOT NULL)`,
      )
      .get(ctx.workspaceId, number) as { bal: number; n: number };
    return row.n === 0 ? null : row.bal;
  };
  // D296 (F2): the description a summary settlement kept out of its entry (§H-TENANT), under the payroll field map.
  const moved = new Map(
    (ctx.store.db.prepare('SELECT payroll_settlement_id, description FROM payroll_settlement_detail WHERE workspace_id = ?').all(ctx.workspaceId) as {
      payroll_settlement_id: string;
      description: string;
    }[]).map((d) => [d.payroll_settlement_id, d.description]),
  );
  const social = String(getSetting<string>(ctx, 'payroll.social_liability_account'));
  const qst = String(getSetting<string>(ctx, 'payroll.qst_liability_account'));
  const answer = ok({
    settlements: kept.map((r) => ({
      id: r.id,
      kind: r.kind,
      insurer: r.insurer,
      contactId: r.contact_id,
      period: r.period,
      postedEntryId: r.posted_entry_id,
      entryDate: r.entry_date,
      statementFileId: r.statement_file_id,
      actor: r.actor,
      createdAt: r.created_at,
      ...(moved.has(r.id) ? { description: moved.get(r.id) as string } : {}),
    })),
    total: kept.length,
    // The signed balance (debit minus credit) of each liability; a liability that owes is negative.
    balances: { [social]: balanceOf(social), [qst]: balanceOf(qst) },
  });
  // SR-C (A24 US-A24.87): under `summary` a stored period that is not a calendar period is withheld from a caller
  // without hr.payroll (a row written before the switch); under `per_person` the answer is today's.
  return maskPayrollOutcome('list_payroll_settlements', answer, (capability) => ctx.capabilities.assert(capability).ok, {
    summary: payrollGlDetail(ctx) === 'summary',
  });
}
